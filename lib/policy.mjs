import { GatewayError } from "./errors.mjs";
import {
  DEFAULT_COMPILED_POLICY, evaluatePolicy, isExecutableRuleId, normalizeDshToolName, UNCLASSIFIED_DSH_RULE_ID,
} from "./policy-rules.mjs";

export { evaluatePolicy, DEFAULT_COMPILED_POLICY, cliExecutableNames } from "./policy-rules.mjs";

function denial(tool, ruleId, detail, code = "EXTERNAL_TOOL_REQUIRED") {
  const env = {
    schema: "external-tool-gateway/result-v1", ok: false, status: "blocked", code, blockedTool: tool, ruleId,
    message: "本次未执行。该通路命中外部工具网关策略（" + ruleId + "）：" + (detail || "默认拒绝。") + " 禁止重试/换命令/换工具/自行登记；本拒绝不创建 requestId、不询问。",
    final: true,
  };
  return { action: "deny", code, ruleId, policyLevel: "black", tool, reason: JSON.stringify(env), detail };
}
function allow(tool, rule) { return { action: "allow", policyLevel: rule?.level ?? "allow", ruleId: rule?.id ?? null, tool }; }

// Compatibility export used by existing callers/tests. No source inspection is
// performed: every run_code spelling is denied by the declarative blacklist.
export function runCodePolicy(_code) {
  return { ok: false, ruleId: "run_code.disabled" };
}
export function isDisabledRunCodeTool(name) {
  if (typeof name !== "string" || !name) return false;
  const d = evaluatePolicy(DEFAULT_COMPILED_POLICY, { kind: "dsh", toolName: name, args: {} });
  return d.level === "black" && d.rule?.id === "run_code.disabled";
}
export function isExecutableChannelTool(name) {
  if (typeof name !== "string" || !name) return false;
  const d = evaluatePolicy(DEFAULT_COMPILED_POLICY, { kind: "dsh", toolName: name, args: {} });
  return d.level === "black" && isExecutableRuleId(d.rule?.id);
}
export function isDangerousToolName(name) {
  if (typeof name !== "string" || !name || name === "external_tool") return true;
  const d = evaluatePolicy(DEFAULT_COMPILED_POLICY, { kind: "dsh", toolName: name, args: {} });
  return d.level === "black";
}

// Guard/pre-execute classification. The active table comes from tools.db via
// config.policyTable; there is deliberately no runtime fallback to the seed.
// black => direct block; gray => Host creates a real pending / checks a
// one-time permit; allow => pass; unknown DSH => gray; malformed calls => deny.
export function classifyExecution(exec, _getDefinition, config) {
  const name = exec?.name;
  if (typeof name !== "string" || !name.trim() || name.length > 256 || name.includes("\0")) {
    return denial(typeof name === "string" && name.length <= 256 ? name : "unknown", "tool.unknown", "工具名为空或畸形。");
  }
  const rawArgs = exec.arguments === undefined ? {} : exec.arguments;
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
    return denial(name, "tool.invalid_arguments", "工具参数不是 JSON 对象，按畸形调用直接拒绝。", "ARGUMENTS_INVALID");
  }
  const table = config?.policyTable;
  if (!table || table.source !== "sqlite") {
    return denial(name, "policy.unavailable", "活动策略未从 tools.db 成功载入，fail-closed 拒绝。");
  }
  let decision;
  try { decision = evaluatePolicy(table, { kind: "dsh", toolName: name, args: rawArgs }); }
  catch (e) {
    return denial(name, "policy.unavailable", "策略表不可用，按 fail-closed 拒绝：" + String(e?.message || e));
  }
  if (decision.level === "black") {
    const rule = decision.rule;
    return denial(name, rule.id, rule.reason, rule.code ?? "EXTERNAL_TOOL_REQUIRED");
  }
  if (decision.action === "allow") return allow(name, decision.rule);
  if (decision.level === "gray") {
    const ruleId = decision.rule?.id ?? (decision.unclassified ? UNCLASSIFIED_DSH_RULE_ID : "gray.dsh");
    return {
      action: "confirm", policyLevel: "gray", ruleId, tool: name,
      reason: decision.rule?.reason ?? "未分类/未知 DSH 工具或 MCP 工具默认进入灰名单，须主对话向用户确认。",
      unclassified: decision.unclassified === true,
    };
  }
  return denial(name, "policy.unavailable", "策略返回未知分类，fail-closed 拒绝。");
}

export const safeToolFamilies = Object.freeze({
  DSH_SAFE_FILE: ["read", "read_image", "write", "edit", "apply_patch", "glob", "grep"],
});
