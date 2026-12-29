import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { GatewayError } from "./errors.mjs";
import { aliasList } from "./registry.mjs";
import { renderTemplate, placeholdersOf } from "./template.mjs";
import { evaluatePolicy, cliExecutableNames } from "./policy-rules.mjs";

const MAX_ARGV = 256, MAX_ARG = 32768, MAX_TOTAL = 131072;
export const stable = (v) => Array.isArray(v) ? `[${v.map(stable).join(",")}]` :
  v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}` : JSON.stringify(v);
export function validateArgv(argv) {
  if (!Array.isArray(argv) || argv.length > MAX_ARGV) throw new GatewayError("INVALID_ARGS", `argv 必须是最多 ${MAX_ARGV} 项的字符串数组`);
  let total = 0;
  for (const a of argv) {
    if (typeof a !== "string" || a.includes("\0") || a.length > MAX_ARG || (total += a.length) > MAX_TOTAL) throw new GatewayError("INVALID_ARGS", "argv 元素类型、长度或总长超限");
  }
  return argv;
}
export function validateBindings(b) {
  if (b == null || typeof b !== "object" || Array.isArray(b)) throw new GatewayError("ARGUMENTS_INVALID", "bindings 必须是对象");
  const keys = Object.keys(b);
  if (keys.length > 64) throw new GatewayError("ARGUMENTS_INVALID", "bindings 最多 64 键");
  for (const k of keys) {
    const v = b[k];
    if (typeof v === "string") { if (v.includes("\0") || v.length > MAX_ARG) throw new GatewayError("ARGUMENTS_INVALID", "binding 值超限"); }
    else if (Array.isArray(v)) { if (v.length > MAX_ARGV || v.some((x) => typeof x !== "string" || x.includes("\0") || x.length > MAX_ARG)) throw new GatewayError("ARGUMENTS_INVALID", "可变 binding 值非法"); }
    else throw new GatewayError("ARGUMENTS_INVALID", "binding 值必须是字符串或字符串数组");
  }
  return b;
}
export function validateCwd(cwd, fallback = process.cwd()) {
  const p = cwd === undefined ? fallback : cwd;
  if (typeof p !== "string" || !p || p.includes("\0") || !path.isAbsolute(p)) throw new GatewayError("INVALID_ARGS", "cwd 必须是绝对现存目录，不展开 ~ 或环境变量");
  let r;
  try { r = fs.realpathSync.native(p); } catch { throw new GatewayError("INVALID_ARGS", "cwd 不存在"); }
  let st;
  try { st = fs.statSync(r); } catch { throw new GatewayError("INVALID_ARGS", "cwd 不可访问"); }
  if (!st.isDirectory()) throw new GatewayError("INVALID_ARGS", "cwd 必须是目录");
  return { cwd: r.startsWith("\\\\?\\") ? r.slice(4) : r, registered: p };
}
function requireRegularFile(registeredPath) {
  if (typeof registeredPath !== "string" || !path.isAbsolute(registeredPath)) throw new GatewayError("EXECUTABLE_CHANGED", "登记路径不是绝对路径");
  let real;
  try { real = fs.realpathSync.native(registeredPath); } catch { throw new GatewayError("EXECUTABLE_CHANGED", "登记程序已不存在", { registeredPath }); }
  let st;
  try { st = fs.statSync(real); } catch { throw new GatewayError("EXECUTABLE_CHANGED", "登记程序不可访问"); }
  if (!st.isFile()) throw new GatewayError("EXECUTABLE_CHANGED", "登记路径不再是常规文件");
  return { realPath: real.startsWith("\\\\?\\") ? real.slice(4) : real, stat: st };
}
export function makePlan({ toolName, type, registeredPath, realPath, args, cwd, timeoutMs, scene, exampleId, templateSnapshot, source }) {
  validateArgv(args);
  const base = { toolName: toolName ?? null, type, registeredPath, realPath, args: [...args], argv: [realPath, ...args], cwd, timeoutMs, scene: scene ?? null, exampleId: exampleId ?? null, templateSnapshot: templateSnapshot ?? null, source: source ?? (exampleId != null ? "example" : "explicit") };
  const fingerprint = crypto.createHash("sha256").update(stable({ type, registeredPath, realPath, argv: base.argv, cwd, scene: base.scene, exampleId: base.exampleId, templateSnapshot: base.templateSnapshot })).digest("hex");
  return { complete: true, toolName: null, ...base, fingerprint };
}
export function verifyPlanUnchanged(plan, currentRegistry) {
  const tool = currentRegistry.tools.find((t) => t.name.toLowerCase() === String(plan.toolName).toLowerCase());
  if (!tool) throw new GatewayError("EXECUTABLE_CHANGED", "待批准工具的登记记录已不存在");
  if (tool.path !== plan.registeredPath || tool.type !== plan.type) throw new GatewayError("EXECUTABLE_CHANGED", "待批准工具的登记路径或类型已改变");
  let real;
  try { real = fs.realpathSync.native(tool.path); } catch { throw new GatewayError("EXECUTABLE_CHANGED", "登记程序已不存在"); }
  if (real.startsWith("\\\\?\\")) real = real.slice(4);
  if (real !== plan.realPath) throw new GatewayError("EXECUTABLE_CHANGED", "登记程序的真实路径已改变");
  const st = fs.statSync(real);
  if (!st.isFile()) throw new GatewayError("EXECUTABLE_CHANGED", "登记程序不再是常规文件");
  if (plan.templateSnapshot != null) {
    const ex = currentRegistry.examples.find((e) => e.id === plan.exampleId);
    if (!ex || ex.template !== plan.templateSnapshot || ex.tool_name.toLowerCase() !== tool.name.toLowerCase()) throw new GatewayError("EXECUTABLE_CHANGED", "待批准范例已改变或不存在");
  }
  const actual = crypto.createHash("sha256").update(stable({ type: plan.type, registeredPath: plan.registeredPath, realPath: plan.realPath, argv: plan.argv, cwd: plan.cwd, scene: plan.scene, exampleId: plan.exampleId, templateSnapshot: plan.templateSnapshot })).digest("hex");
  if (actual !== plan.fingerprint) throw new GatewayError("EXECUTABLE_CHANGED", "计划指纹校验失败");
  return true;
}
export function findTools(registry, name) {
  const needle = String(name).trim().toLowerCase();
  return registry.tools.filter((t) => t.name.toLowerCase() === needle || aliasList(t.aliases).includes(needle));
}
export function planRequest({ registry, toolName, scene, bindings, argv, cwd, timeoutMs, config, maxTimeoutMs }) {
  const input = { tool: toolName };
  const pending = (reasonCode, extra = {}) => ({ auto: false, reasonCode, plan: null, ...extra, input });
  const matches = findTools(registry, toolName);
  if (!matches.length) return pending("UNREGISTERED");
  if (matches.length > 1) return pending("AMBIGUOUS_TOOL", { candidates: matches.map((t) => t.name) });
  const tool = matches[0];
  let realPath;
  try {
    const r = requireRegularFile(tool.path);
    realPath = r.realPath;
  } catch {
    if (!fs.existsSync(tool.path)) return pending("PATH_MISSING");
    return pending("PATH_NOT_FILE");
  }
  if (!["cli", "gui"].includes(tool.type)) return pending("TOOL_TYPE_UNKNOWN");
  const planBase = { toolName: tool.name, type: tool.type, registeredPath: tool.path, realPath, cwd, timeoutMs };
  const complete = (args, meta = {}) => {
    const plan = makePlan({ ...planBase, args, ...meta });
    return { plan, input: { ...input, ...meta } };
  };
  let failure = null, made = null;
  if (argv !== undefined) {
    if (bindings !== undefined || scene !== undefined) throw new GatewayError("INVALID_ARGS", "显式 argv（args 别名）不能与 scene/bindings 预设同时提供");
    made = complete(validateArgv(argv), { source: "explicit" });
  } else {
    const examples = registry.examples.filter((e) => e.tool_name.toLowerCase() === tool.name.toLowerCase());
    if (!examples.length) failure = "NO_EXAMPLE";
    else {
      let ex;
      if (scene === undefined) {
        if (examples.length === 1) ex = examples[0];
        else failure = "AMBIGUOUS_EXAMPLE";
      } else {
        ex = examples.find((e) => e.scene === scene);
        if (!ex) failure = "SCENE_NOT_FOUND";
      }
      if (ex && failure === null) {
        if (bindings === undefined && placeholdersOf(ex.template).length > 0) failure = "ARGUMENTS_MISSING";
        else {
          try {
            const actualBindings = bindings ?? {};
            validateBindings(actualBindings);
            const args = renderTemplate(ex.template, actualBindings);
            made = complete(args, { scene: ex.scene, exampleId: ex.id, templateSnapshot: ex.template, source: "example" });
          } catch (e) {
            if (e instanceof GatewayError && ["ARGUMENTS_MISSING", "ARGUMENTS_INVALID", "ARGUMENTS_EXTRA"].includes(e.code)) failure = e.code;
            else failure = "EXAMPLE_UNSUPPORTED";
          }
        }
      }
    }
  }
  if (tool.type === "gui") {
    if (made) return { auto: false, reasonCode: "GUI", plan: made.plan, input: made.input };
    return pending(failure ?? "EXAMPLE_UNSUPPORTED");
  }
  const ext = path.extname(realPath).toLowerCase();
  if (!config.allowedExecutableExtensions.includes(ext)) {
    return pending("UNSUPPORTED_EXECUTABLE", made ? { plan: made.plan } : {});
  }
  if (failure) return pending(failure);
  if (!made) return pending("EXAMPLE_UNSUPPORTED");
  // Three-tier routing for a registered, path-validated CLI. Explicit argv
  // needs no example; a matched preset is evaluated identically. Blacklist
  // wins over graylist, which wins over the registered-CLI default allow.
  const policy = evaluatePolicy(config.policyTable, {
    kind: "cli", toolName: tool.name,
    executableNames: cliExecutableNames(tool.name, realPath),
    args: made.plan.args,
  });
  if (policy.level === "black") {
    return { auto: false, reasonCode: "POLICY_DENIED", policyLevel: "black", ruleId: policy.rule.id, policyCode: policy.rule.code ?? "EXTERNAL_TOOL_REQUIRED", policyReason: policy.rule.reason, plan: made.plan, input };
  }
  if (policy.level === "gray") {
    return { auto: false, reasonCode: "GRAYLISTED", policyLevel: "gray", ruleId: policy.rule.id, policyReason: policy.rule.reason, plan: made.plan, input: made.input };
  }
  return { auto: true, reasonCode: null, plan: made.plan, input: made.input, ruleId: policy.rule?.id ?? null, policyLevel: policy.rule?.level ?? "default" };
}
