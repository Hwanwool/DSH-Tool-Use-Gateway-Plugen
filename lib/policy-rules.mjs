import { GatewayError } from "./errors.mjs";

// Declarative three-tier policy (t8 / SPEC v1.4). Runtime decisions use the
// validated table loaded from tools.db (policy-rules.mjs has no runtime
// fallback). DEFAULT_POLICY_TABLE below is the immutable migration seed
// snapshot only; compiling a table from explicit rules is shared by migrate
// and the read-only loader.
export const POLICY_SCHEMA = "external-tool-gateway/policy-v1";
export const POLICY_LEVELS = Object.freeze(["black", "gray", "allow"]);
export const UNCLASSIFIED_DSH_RULE_ID = "gray.dsh.unclassified";

// Computer-operation names are handled by the gray rule below. Both generic
// black channel patterns explicitly exclude that namespace so black priority
// cannot steal cua*/computer*/terminal*/process* (especially cua_run_code).
const COMPUTER_GRAY_NAMESPACE = String.raw`(?:cua|computer|terminal|process)`;
const EXECUTABLE_CHANNEL_SOURCE = String.raw`^(?!(?:cua|computer|terminal|process))(?:pwsh|powershell|bash|zsh|sh|cmd|shell|wsl|git[_-]?bash|exec|execute|spawn|launch|subprocess|child[_-]?process|start(?:[_-]?process)?|download|job[_-]?start|run[_-]?(?:code|js|javascript|ts|typescript|script|program|command|macro|tool|python|node|deno|bun)|runcode|eval|evaluate|interpreter|repl|code[_-]?(?:exec|execute|execution|run|runner|interpreter)|javascript|typescript|ecmascript|js|ts|tsx|jsx|node|nodejs|deno|bun|python\d*|python|py|ruby|perl|php|vbscript|wscript|cscript|mshta|curl|wget|aria2|bitsadmin|start[_-]?bits|invoke[_-]?webrequest|invoke[_-]?restmethod|fetch[_-]?url|http[_-]?(?:get|request)|file[_-]?download(?:er)?|os[_-]?command|system|command[_-]?(?:exec|execute|run|line))(?:$|[._-])|download`;
const RUNNERISH_CHANNEL_SOURCE = String.raw`^(?!(?:cua|computer|terminal|process)).*(?:^|[._:-])(?:run|execute|exec|spawn|launch|start|invoke)[._-]?[a-z0-9._-]*(?:code|script|javascript|typescript|python|node|deno|bun|ruby|perl|php|shell|cmd|powershell|pwsh|bash|command|process|program|macro|tool|eval|expression)$`;

const PLUGIN_READ_ACTIONS = Object.freeze(["list_plugins", "list_bundles", "list_version_exemptions"]);

const DSH_SAFE_FILES = ["read", "read_image", "write", "edit", "apply_patch", "glob", "grep"];
const DSH_SAFE_META = [
  "skill", "ask_user_question", "todo_write", "present",
  "create_goal", "get_goal", "update_goal",
  "schedule_create", "schedule_list", "schedule_view", "schedule_edit",
  "web_search", "web_fetch", "cordis_inspect",
  "load_workspace_dependencies", "enter_worktree", "exit_worktree",
  "compress", "decompress", "search_context",
  "acp_status", "acp_cache", "acp_read_original_image",
  "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource",
];
const DSH_AGENT_TEAMS = [
  "agent_teams_create", "agent_teams_approve", "agent_teams_edit_plan",
  "agent_teams_add_member", "agent_teams_remove_member", "agent_teams_create_task",
  "agent_teams_reassign_task", "agent_teams_claim_task", "agent_teams_update_task",
  "agent_teams_amend_task", "agent_teams_send_message", "agent_teams_status",
  "agent_teams_resume", "agent_teams_delete",
];
const DSH_SAFE_COLLAB = [
  "external_tool", "subagent", "subagent_fork", "workflow", "list_agents", "send_message",
  "list_subagent_models", "wait_agent", "job_list", "job_output", ...DSH_AGENT_TEAMS,
];
const DSH_MEMORY_MCP = [
  "mcp__memory__create_entities", "mcp__memory__create_relations",
  "mcp__memory__add_observations", "mcp__memory__delete_entities",
  "mcp__memory__delete_observations", "mcp__memory__delete_relations",
  "mcp__memory__read_graph", "mcp__memory__search_nodes", "mcp__memory__open_nodes",
];
const DSH_MEMORY_LEGACY = DSH_MEMORY_MCP.map((n) => n.replace(/^mcp__memory__/, "memory__"));

// Initial gray entries are deliberately conservative routing hints, not a
// security boundary. A missed destructive invocation is handled by user review
// of the explicit argv; a false positive only asks for confirmation.
const CLI_GRAY_RULES = [
  { id: "gray.cli.git.push", target: { kind: "cli", executables: ["git"], tokensAny: ["push"] }, reason: "git push 会发布/改写远端状态，需用户确认。" },
  { id: "gray.cli.git.remote.add", target: { kind: "cli", executables: ["git"], tokensAll: ["remote", "add"] }, reason: "git remote 写入（add）会改动远端配置，需用户确认。" },
  { id: "gray.cli.git.remote.set-url", target: { kind: "cli", executables: ["git"], tokensAll: ["remote", "set-url"] }, reason: "git remote 写入（set-url）会改动远端配置，需用户确认。" },
  { id: "gray.cli.git.remote.remove", target: { kind: "cli", executables: ["git"], tokensAll: ["remote", "remove"] }, reason: "git remote 写入（remove）会改动远端配置，需用户确认。" },
  { id: "gray.cli.git.remote.rename", target: { kind: "cli", executables: ["git"], tokensAll: ["remote", "rename"] }, reason: "git remote 写入（rename）会改动远端配置，需用户确认。" },
  { id: "gray.cli.git.reset-hard", target: { kind: "cli", executables: ["git"], tokensAll: ["reset", "--hard"] }, reason: "git reset --hard 会丢弃工作区改动，需用户确认。" },
  { id: "gray.cli.git.clean-force", target: { kind: "cli", executables: ["git"], tokensAll: ["clean"], argRegexAny: [String.raw`^--force$`, String.raw`^-[A-Za-z]*f[A-Za-z]*$`] }, reason: "git clean -f/-fd 会永久删除未跟踪文件，需用户确认。" },
  { id: "gray.cli.publish", target: { kind: "cli", executables: ["npm", "pnpm", "yarn"], tokensAny: ["publish", "unpublish"] }, reason: "npm/pnpm/yarn publish 或 unpublish 会发布/撤回软件包，需用户确认。" },
  { id: "gray.cli.credentials.git", target: { kind: "cli", executables: ["git"], tokensAny: ["credential", "credential-store", "credential-cache", "credential-manager", "credential-manager-core"] }, reason: "git credential 读写/清除凭据，需用户确认。" },
  { id: "gray.cli.credentials.gh-auth", target: { kind: "cli", executables: ["gh"], tokensAny: ["auth"] }, reason: "gh auth 登录/刷新/读取凭据，需用户确认。" },
  { id: "gray.cli.credentials.gh-secret", target: { kind: "cli", executables: ["gh"], tokensAny: ["secret"] }, reason: "gh secret 涉及仓库凭据/密钥，需用户确认。" },
  { id: "gray.cli.credentials.container", target: { kind: "cli", executables: ["docker", "podman"], tokensAny: ["login", "logout"] }, reason: "容器运行时 login/logout 读写凭据，需用户确认。" },
  { id: "gray.cli.credentials.node-pm", target: { kind: "cli", executables: ["npm", "pnpm", "yarn"], tokensAny: ["login", "logout", "adduser", "token"] }, reason: "包管理器登录/令牌操作涉及凭据，需用户确认。" },
  { id: "gray.cli.credentials.aws-configure", target: { kind: "cli", executables: ["aws"], tokensAny: ["configure", "sso"] }, reason: "aws configure/sso 读写凭据，需用户确认。" },
  { id: "gray.cli.credentials.aws-session-token", target: { kind: "cli", executables: ["aws"], tokensAll: ["sts", "get-session-token"] }, reason: "aws sts get-session-token 返回临时凭据，需用户确认。" },
  { id: "gray.cli.credentials.gcloud-auth", target: { kind: "cli", executables: ["gcloud"], tokensAny: ["auth"] }, reason: "gcloud auth 登录/刷新/输出访问凭据，需用户确认。" },
  { id: "gray.cli.credentials.az-auth", target: { kind: "cli", executables: ["az"], tokensAny: ["login", "logout"] }, reason: "az login/logout 读写凭据，需用户确认。" },
  { id: "gray.cli.credentials.az-token", target: { kind: "cli", executables: ["az"], tokensAll: ["account", "get-access-token"] }, reason: "az account get-access-token 返回访问凭据，需用户确认。" },
  { id: "gray.cli.credentials.kubectl-config", target: { kind: "cli", executables: ["kubectl"], tokensAny: ["config"] }, reason: "kubectl config 可能读写集群凭据，需用户确认。" },
  { id: "gray.cli.credentials.ssh-agent", target: { kind: "cli", executables: ["ssh-add", "ssh-keygen", "ssh-copy-id", "cmdkey"] }, reason: "SSH 密钥/代理或系统凭据操作，需用户确认。" },
  { id: "gray.cli.credentials.managers", target: { kind: "cli", executables: ["vault", "op", "pass", "security"] }, reason: "凭据管理器操作可能读取或修改秘密，需用户确认。" },
];

// Direct downloaders are a hard (black) policy, not an approval prompt.
const CLI_BLACK_RULES = [
  { id: "black.cli.downloader.direct", target: { kind: "cli", executables: ["curl", "wget", "aria2", "aria2c"] }, reason: "直接下载器 curl/wget/aria2/aria2c 属于黑名单，直接拒绝且不询问；请通过已登记下载工具的 external_tool 预设/显式参数执行。" },
];

export const DEFAULT_POLICY_TABLE = Object.freeze({
  schema: POLICY_SCHEMA,
  rules: Object.freeze([
    // --- DSH tool-channel blacklist (whole channels; no PowerShell/Bash built-in exemption) ---
    { id: "run_code.disabled", level: "black", target: { kind: "dsh", toolPatterns: ["^run[_-]?code$"] }, code: "RUN_CODE_DISABLED", reason: "v1.1 security revision: run_code/PTC 无法证明宿主隔离，所有调用者、所有源码、所有配置无条件拒绝。" },
    { id: "black.dsh.pwsh", level: "black", target: { kind: "dsh", tools: ["pwsh"] }, reason: "整个 pwsh 通道已列入黑名单（v1.3 取消既有极窄 PowerShell 安全内建放行）；请使用 external_tool 的已登记 CLI。" },
    { id: "black.dsh.powershell", level: "black", target: { kind: "dsh", tools: ["powershell"] }, reason: "整个 powershell 通道已列入黑名单（v1.3 取消既有极窄 PowerShell 安全内建放行）；请使用 external_tool 的已登记 CLI。" },
    { id: "black.dsh.bash", level: "black", target: { kind: "dsh", tools: ["bash"] }, reason: "整个 bash 通道已列入黑名单（v1.3 取消既有极窄 Bash 安全内建放行）；请使用 external_tool 的已登记 CLI。" },
    { id: "gray.dsh.computer", level: "gray", target: { kind: "dsh", toolPatterns: ["^cua", "^computer", "^terminal", "^process"] }, reason: "CUA/computer/terminal/process 家族（含 cua_run_code）可操作 GUI、执行 JS 或启动进程，须主对话向用户确认后签发一次性重试许可。" },
    { id: "tool.executable_channel", level: "black", target: { kind: "dsh", toolPatterns: [EXECUTABLE_CHANNEL_SOURCE, RUNNERISH_CHANNEL_SOURCE] }, reason: "可执行 JS、脚本解释器、shell、GUI、下载器或子进程家族，未登记入口一律黑名单拒绝；不可经 allowedExtraTools 放行。" },
    { id: "gray.dsh.job-kill", level: "gray", target: { kind: "dsh", tools: ["job_kill"] }, reason: "job_kill 可终止进程/作业，须主对话向用户确认后签发一次性重试许可。" },
    { id: "gray.dsh.plugin-manager-mutation", level: "gray", target: { kind: "dsh", tools: ["plugin_manager"], argNotIn: { action: PLUGIN_READ_ACTIONS } }, reason: "plugin_manager 的安装/卸载/启停/更新选择/版本豁免等变更须主对话向用户确认；只读列举保持放行。" },
    ...CLI_BLACK_RULES.map((r) => ({ ...r, level: "black" })),
    // --- DSH allowlist: safe native tools from installed Tool.listTools + exact AgentTeams names + exact memory MCP + MCP resource reads ---
    { id: "allow.dsh.files", level: "allow", target: { kind: "dsh", tools: DSH_SAFE_FILES }, reason: "DSH 原生文件工具（不启动外部程序；写操作仍受 AGENTS 确认约束）。" },
    { id: "allow.dsh.meta", level: "allow", target: { kind: "dsh", tools: DSH_SAFE_META }, reason: "DSH 原生上下文/ACP/MCP 只读资源/依赖/调度/工作区与信息查询工具。" },
    { id: "allow.dsh.collab", level: "allow", target: { kind: "dsh", tools: DSH_SAFE_COLLAB }, reason: "DSH 协作、AgentTeams 全部 14 个实际工具、后台作业只读与网关自身。" },
    { id: "allow.dsh.team-task-family", level: "allow", target: { kind: "dsh", toolPrefixes: ["team_task_"] }, reason: "原生 team_task_* 协作任务工具（精确前缀仅匹配完整原始工具名，不扩展到任意 MCP 命名空间）。" },
    { id: "allow.dsh.memory-mcp", level: "allow", target: { kind: "dsh", tools: DSH_MEMORY_MCP }, reason: "已配置 memory MCP 的九个实际数据操作，精确枚举，不泛开任意 mcp__*。" },
    { id: "allow.dsh.memory-legacy", level: "allow", target: { kind: "dsh", tools: DSH_MEMORY_LEGACY }, reason: "兼容旧单下划线 memory__* 的九个数据操作。" },
    { id: "allow.dsh.plugin-read", level: "allow", target: { kind: "dsh", tools: ["plugin_manager"], argIn: { action: PLUGIN_READ_ACTIONS } }, reason: "plugin_manager 只读列举动作允许。" },
    // --- CLI gray rules (default for a registered, path-validated CLI with explicit argv or a matching preset is allow) ---
    ...CLI_GRAY_RULES.map((r) => ({ ...r, level: "gray" })),
  ]),
});

function invalid(message) { return new GatewayError("CONFIG_INVALID", `策略配置非法：${message}`); }
function isPlainObject(v) { return !!v && typeof v === "object" && !Array.isArray(v); }
function nonEmptyString(v, max = 2000) { return typeof v === "string" && v.trim().length > 0 && v.length <= max; }
function stringArray(v, { name, allowEmpty = true, max = 256, maxLen = 2048, pattern } = {}) {
  if (!Array.isArray(v) || (!allowEmpty && v.length === 0) || v.length > max) throw invalid(`${name} 必须是${allowEmpty ? "" : "非空"}字符串数组`);
  for (const x of v) {
    if (!nonEmptyString(x, maxLen)) throw invalid(`${name} 含非法字符串`);
    if (pattern && !pattern.test(x)) throw invalid(`${name} 含不支持的值 ${x}`);
  }
  return [...new Set(v)];
}
function compileRegex(pattern, flags, where) {
  if (typeof pattern !== "string" || !pattern || pattern.length > 4096) throw invalid(`${where} 必须是非空正则字符串`);
  try { return new RegExp(pattern, flags); } catch (e) { throw invalid(`${where} 正则无法编译: ${String(e?.message || e)}`); }
}
function requireKnownKeys(obj, allowed, where) {
  for (const k of Object.keys(obj)) if (!allowed.has(k)) throw invalid(`${where} 含未知字段 ${k}`);
}
function compileArgMap(value, where) {
  if (value === undefined) return null;
  if (!isPlainObject(value) || !Object.keys(value).length || Object.keys(value).length > 32) throw invalid(`${where} 必须是非空对象`);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (!/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(k)) throw invalid(`${where} 参数名非法`);
    out[k] = stringArray(v, { name: `${where}.${k}`, allowEmpty: false, max: 128, maxLen: 512 });
  }
  return Object.freeze(out);
}
function compileDshTarget(t, where) {
  if (!isPlainObject(t)) throw invalid(`${where} 必须是对象`);
  requireKnownKeys(t, new Set(["kind", "tools", "toolPatterns", "toolPrefixes", "argIn", "argNotIn"]), where);
  const out = { kind: "dsh" };
  if (t.tools !== undefined) out.tools = Object.freeze(stringArray(t.tools, { name: `${where}.tools`, allowEmpty: false, max: 256, maxLen: 128, pattern: /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/ }));
  if (t.toolPatterns !== undefined) {
    const patterns = stringArray(t.toolPatterns, { name: `${where}.toolPatterns`, allowEmpty: false, max: 64, maxLen: 4096 });
    out._toolPatterns = Object.freeze(patterns.map((p, i) => compileRegex(p, "i", `${where}.toolPatterns[${i}]`)));
    out.toolPatterns = Object.freeze(patterns);
  }
  if (t.toolPrefixes !== undefined) {
    const p = stringArray(t.toolPrefixes, { name: `${where}.toolPrefixes`, allowEmpty: false, max: 64, maxLen: 128 });
    for (const x of p) if (!/^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/.test(x)) throw invalid(`${where}.toolPrefixes 非法前缀`);
    out.toolPrefixes = Object.freeze(p);
  }
  if (!out.tools && !out._toolPatterns && !out.toolPrefixes) throw invalid(`${where} 必须含 tools/toolPatterns/toolPrefixes`);
  out.argIn = compileArgMap(t.argIn, `${where}.argIn`);
  out.argNotIn = compileArgMap(t.argNotIn, `${where}.argNotIn`);
  if (out.argIn && out.argNotIn) throw invalid(`${where} 不得同时含 argIn 与 argNotIn`);
  return Object.freeze(out);
}
function compileCliTarget(t, where) {
  if (!isPlainObject(t)) throw invalid(`${where} 必须是对象`);
  requireKnownKeys(t, new Set(["kind", "executables", "tokensAny", "tokensAll", "argRegexAny"]), where);
  const out = { kind: "cli" };
  out.executables = Object.freeze(stringArray(t.executables, { name: `${where}.executables`, allowEmpty: false, max: 64, maxLen: 128, pattern: /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,127}$/ }).map((x) => x.toLowerCase()));
  if (t.tokensAny !== undefined) out.tokensAny = Object.freeze(stringArray(t.tokensAny, { name: `${where}.tokensAny`, allowEmpty: false, max: 128, maxLen: 512 }));
  if (t.tokensAll !== undefined) out.tokensAll = Object.freeze(stringArray(t.tokensAll, { name: `${where}.tokensAll`, allowEmpty: false, max: 128, maxLen: 512 }));
  if (t.argRegexAny !== undefined) {
    const patterns = stringArray(t.argRegexAny, { name: `${where}.argRegexAny`, allowEmpty: false, max: 64, maxLen: 4096 });
    out._argRegexAny = Object.freeze(patterns.map((p, i) => compileRegex(p, "", `${where}.argRegexAny[${i}]`)));
    out.argRegexAny = Object.freeze(patterns);
  }
  return Object.freeze(out);
}
function compileRule(rule, { where, allowedLevels, compile = true }) {
  if (!isPlainObject(rule)) throw invalid(`${where} 必须是对象`);
  requireKnownKeys(rule, new Set(["id", "level", "target", "reason", "code"]), where);
  if (typeof rule.id !== "string" || !/^[A-Za-z][A-Za-z0-9_.:-]{1,127}$/.test(rule.id)) throw invalid(`${where}.id 非法`);
  if (!allowedLevels.includes(rule.level)) throw invalid(`${where}.level 非法（允许 ${allowedLevels.join("/")}）`);
  if (!nonEmptyString(rule.reason)) throw invalid(`${where}.reason 必须是非空字符串（<=2000）`);
  if (rule.code !== undefined && (typeof rule.code !== "string" || !/^[A-Z][A-Z0-9_]{2,63}$/.test(rule.code))) throw invalid(`${where}.code 非法`);
  if (!isPlainObject(rule.target) || typeof rule.target.kind !== "string") throw invalid(`${where}.target 必须是带 kind 的对象`);
  if (!compile) return Object.freeze({ ...rule, target: Object.freeze({ ...rule.target }) });
  const target = rule.target.kind === "dsh" ? compileDshTarget(rule.target, `${where}.target`) : rule.target.kind === "cli" ? compileCliTarget(rule.target, `${where}.target`) : (() => { throw invalid(`${where}.target.kind 必须是 dsh 或 cli`); })();
  return Object.freeze({ id: rule.id, level: rule.level, target, reason: rule.reason, ...(rule.code ? { code: rule.code } : {}) });
}

export function compilePolicyTable({ baseRules = DEFAULT_POLICY_TABLE.rules, extraRules = [], allowedExtraTools = [], deniedExtraTools = [] } = {}) {
  if (!Array.isArray(extraRules)) throw invalid("extraPolicyRules 必须是规则数组");
  if (!Array.isArray(baseRules)) throw invalid("策略规则必须是数组");
  const base = baseRules;
  const synthetic = [];
  if (deniedExtraTools.length) synthetic.push({ id: "config.deniedExtra", level: "black", target: { kind: "dsh", tools: deniedExtraTools }, reason: "运维配置明确拒绝该工具。" });
  if (allowedExtraTools.length) synthetic.push({ id: "config.allowedExtra", level: "allow", target: { kind: "dsh", tools: allowedExtraTools }, reason: "运维配置明确允许的额外只读工具。" });
  const compiled = [];
  const seen = new Set();
  for (const [i, r] of [...base, ...synthetic, ...extraRules].entries()) {
    // Only built-in and config synthetic rules may use allow; operator extras cannot weaken the baseline.
    const isOperatorExtra = i >= base.length + synthetic.length;
    const allowedLevels = isOperatorExtra ? ["gray", "black"] : ["allow", "gray", "black"];
    const c = compileRule(r, { where: isOperatorExtra ? `extraPolicyRules[${i - base.length - synthetic.length}]` : `rules[${i}]`, allowedLevels });
    if (seen.has(c.id)) throw invalid(`规则 id 重复：${c.id}`);
    seen.add(c.id);
    compiled.push(c);
  }
  return Object.freeze({ schema: POLICY_SCHEMA, rules: Object.freeze(compiled) });
}

// Built-in default compiled once; configs may append gray/black rules.
export const DEFAULT_COMPILED_POLICY = compilePolicyTable();

export function normalizeDshToolName(name) {
  return String(name).replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}
function compactVariant(value) { return value.replace(/[_\-.]/g, ""); }
export function dshToolCandidates(name) {
  const lower = normalizeDshToolName(name);
  const out = new Set([lower, compactVariant(lower)]);
  for (const part of lower.split(/__|[:/.]/)) {
    if (!part) continue;
    out.add(part);
    out.add(compactVariant(part));
  }
  return out;
}
function executableNames(target) {
  const out = new Set();
  for (const n of target.executableNames ?? []) if (typeof n === "string" && n) out.add(n.toLowerCase());
  return out;
}
function ruleMatches(rule, target) {
  const spec = rule.target;
  if (spec.kind === "dsh") {
    if (target.kind !== "dsh") return false;
    const name = target.toolName;
    if (spec.tools && !spec.tools.includes(name)) return false;
    if (spec.toolPrefixes && !spec.toolPrefixes.some((p) => name.startsWith(p))) return false;
    if (spec._toolPatterns) {
      const candidates = [...dshToolCandidates(name)];
      if (!candidates.some((c) => spec._toolPatterns.some((rx) => rx.test(c)))) return false;
    }
    const args = target.args && typeof target.args === "object" && !Array.isArray(target.args) ? target.args : {};
    if (spec.argIn) for (const [k, vals] of Object.entries(spec.argIn)) if (!vals.includes(args[k])) return false;
    if (spec.argNotIn) for (const [k, vals] of Object.entries(spec.argNotIn)) if (vals.includes(args[k])) return false;
    return true;
  }
  if (target.kind !== "cli") return false;
  const names = executableNames(target);
  if (!spec.executables.some((x) => names.has(x))) return false;
  const argv = Array.isArray(target.args) ? target.args : [];
  if (spec.tokensAny && !argv.some((a) => spec.tokensAny.includes(a))) return false;
  if (spec.tokensAll && !spec.tokensAll.every((t) => argv.includes(t))) return false;
  if (spec._argRegexAny && !argv.some((a) => spec._argRegexAny.some((rx) => rx.test(a)))) return false;
  return true;
}
export function evaluatePolicy(table, target) {
  if (!table || !Array.isArray(table.rules)) throw new GatewayError("CONFIG_INVALID", "策略表不可用，fail-closed 拒绝。");
  const matches = [];
  for (const rule of table.rules) if (ruleMatches(rule, target)) matches.push(rule);
  const black = matches.find((r) => r.level === "black");
  if (black) return { level: "black", action: "deny", rule: black };
  const gray = matches.find((r) => r.level === "gray");
  if (gray) return { level: "gray", action: "confirm", rule: gray };
  const allow = matches.find((r) => r.level === "allow");
  if (allow) return { level: "allow", action: "allow", rule: allow };
  if (target.kind === "cli") return { level: "default", action: "allow", rule: null };
  // Unknown/unclassified DSH tools are gray: the Host pre-execute hook creates
  // a real pending request instead of silently executing or unconditionally
  // refusing. Malformed/empty names are rejected earlier by policy.mjs.
  return { level: "gray", action: "confirm", rule: null, unclassified: true };
}
export function isExecutableRuleId(id) {
  return ["run_code.disabled", "tool.executable_channel", "black.dsh.pwsh", "black.dsh.powershell", "black.dsh.bash"].includes(id);
}
export function cliExecutableNames(toolName, realPath) {
  const out = new Set();
  if (typeof toolName === "string") out.add(toolName.replace(/\.(exe|cmd|bat|com)$/i, "").toLowerCase());
  if (typeof realPath === "string") {
    const base = realPath.split(/[\\/]/).pop() ?? "";
    out.add(base.replace(/\.(exe|cmd|bat|com)$/i, "").toLowerCase());
  }
  return out;
}
