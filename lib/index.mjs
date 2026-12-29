import { parseConfig } from "./config.mjs";
import { Gateway } from "./gateway.mjs";
import { GatewayError } from "./errors.mjs";
import { classifyExecution } from "./policy.mjs";
import { CaptainToolGuard } from "./captain-guard.mjs";

export const name = "external-tool-gateway";
export const inject = ["tools", "agents"];

const DESCRIPTION = [
  "外部工具网关（全局、唯一入口，三档策略 v1.4）。调用本机已登记程序、查询 exe-path 登记库必须使用本工具；下载经已登记下载工具；不得绕过网关直接用 shell/脚本。",
  "默认放行：已登记、真实路径校验通过的 CLI 可用显式参数直接执行，不要求命中登记范例：action=run {tool, argv:[...参数], cwd?, timeoutMs?}（args 是 argv 的别名，二选一）。argv 逐参数原样传给真实程序，不经 shell；空数组允许。登记 examples 只是推荐/预设，旧 action=run {tool,scene,bindings,...} 继续兼容；显式 argv 与 scene/bindings 不可混用。",
  "三档优先级：黑名单 > 灰名单 > 默认放行（活动规则只读来自 tools.db 的 policy_rules，缺失/非法 fail-closed）。命中黑名单直接拒绝（无 requestId、不询问、只审计）；命中 CLI 灰名单（如 git push、凭据命令）不执行，返回 pending_confirmation + requestId，等待主对话向用户确认；node/python 作为已登记 CLI 的显式参数调用默认放行，除非命中其灰名单子命令/凭据规则。",
  "DSH 工具灰名单（cua*/computer*/terminal*/process*、job_kill、plugin_manager 变更动作、未分类 mcp__*/未知 DSH）首次调用不执行，生成 DSH pending + requestId；子代理被冻结、所有 external_tool 调用被拒绝并需向 captain 上报。run_code/pwsh/powershell/bash、直接下载器 curl/wget/aria2/aria2c、通用可执行通道兜底是黑名单，直接拒绝且不可批准。job_list/job_output、plugin_manager 只读列举、精确白名单 DSH 工具默认放行。",
  "DSH 灰名单 pending 只能由主对话 action=resolve：approve 仅签发有期限的一次性重试许可，不代执行；reject 不签发许可，并在同一原子状态写入中解除该 requestId 对应的调用者冻结（不影响其它请求）。原调用方只有重试相同工具+相同规范化参数才可使用一次；已用、过期、改参数/工具/调用者都会重新 pending。许可不撤销已批准 DSH 工具的宿主副作用，不是 OS 沙箱。",
  "仅主对话可用 action=release（别名 dismiss）处理历史兼容：对已是终态 REJECTED 且仍有残留 freeze 的请求，按 requestId 幂等清除该请求对应的调用者冻结；不执行、不改写原拒绝决定、不触碰其它请求冻结。未知/非 REJECTED 请求拒绝；子代理/未知会话返回 RELEASE_NOT_MAIN。",
  "supplement 仍保持 pending，只用于记录澄清/补充；用户重新确认后才能 approve。若待确认请求中没有完整计划（例如未登记），approve 会返回 PLAN_INCOMPLETE，不能执行。",
  "action=status 可带 requestId 查看权限内请求；不带时列出本会话相关摘要。挂起/拒绝/冻结/错误结果均为最终结果，不得换命令、换工具或改走其他运行时。",
].join("\n");

// Keep this as a plain, supported JSON Schema (rather than a DSH DSL map) so
// registration has zero package-resolution dependency when DSH loads the bundle.
const PARAMETERS = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["query", "run", "status", "resolve", "release", "dismiss"], description: "query=只读登记库；run=请求执行已登记外部工具；status=查看请求；resolve=仅主对话批准/拒绝/补充；release/dismiss=仅主对话幂等清除已 REJECTED 请求的对应历史冻结。" },
    requestId: { type: "string", description: "pending_confirmation 返回的 etg-<uuid>；status/resolve/release/dismiss 使用。禁止编造。" },
    query: { type: "string", description: "query 动作的搜索文本：名称/别名/用途/范例文本。" },
    tool: { type: "string", description: "run 的已登记工具名或别名；不接受路径或命令。" },
    scene: { type: "string", description: "已登记范例 scene；查询或 run 的精确情景。" },
    bindings: { type: "object", additionalProperties: true, description: "run 的预设模板占位符绑定（字符串或字符串数组）；与显式 argv/args 不可混用。" },
    argv: { type: "array", items: { type: "string" }, description: "显式参数向量（程序之后逐参数传入，非完整命令行，不经 shell）；已登记路径有效 CLI 默认放行，无需命中范例；允许空数组；与 scene/bindings 不可混用。" },
    args: { type: "array", items: { type: "string" }, description: "argv 的别名（二选一，不可同时提供）；语义同 argv。" },
    cwd: { type: "string", description: "现存绝对目录路径；默认当前会话工作目录。" },
    timeoutMs: { type: "integer", description: "执行超时（毫秒）；默认及上限由插件配置决定。" },
    decision: { type: "string", enum: ["approve", "reject", "supplement"], description: "仅主对话；CLI approve 需对完整计划明确确认并执行；DSH approve 仅签发一次有期限的重试许可、不代执行。" },
    note: { type: "string", description: "主对话 resolve/release 的决定说明或写入审计的用户决定摘要（release 可选，最长 4000 字符）。" },
    supplement: { type: "object", additionalProperties: true, description: "主对话记录补充：{note?, clarification?:{chosenTool?,chosenScene?}, registration?:...}；仍保持 pending，不自动批准。" },
  },
  required: ["action"],
  additionalProperties: true,
};

const OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    schema: { type: "string" }, ok: { type: "boolean" }, status: { type: "string" }, requestId: { type: "string" },
    requestStatus: { type: "string" }, code: { type: "string" }, message: { type: "string" }, final: { type: "boolean" },
  },
  additionalProperties: true,
};

export function createExternalTool(config, options = {}) {
  const gateway = options.gateway ?? new Gateway(config, options);
  // Raw ToolsService definition: only name/description/parameters/output/host/
  // execute are needed here. Deliberately no isConcurrencySafe or timeoutMs.
  const tool = {
    name: "external_tool",
    description: DESCRIPTION,
    parameters: PARAMETERS,
    host: "independent",
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: "text", text: JSON.stringify(value, null, 2) }],
    },
    async execute(args, exec) {
      try { return await gateway.handle(args, exec); }
      catch (e) {
        const err = e instanceof GatewayError ? e : new GatewayError("INTERNAL_ERROR", "外部工具网关内部错误；未确认程序是否启动。请上报主对话，不得自动重试。", { cause: String(e?.message || e) });
        const env = { ...err.envelope(), message: err.message, ...(err.details !== undefined ? { details: err.details } : {}), ...(err.extra ?? {}) };
        const failure = new Error(JSON.stringify(env, null, 2));
        failure.name = "ExternalToolGatewayError";
        failure.code = env.code;
        failure.envelope = env;
        throw failure;
      }
    },
  };
  return { gateway, tool };
}

export function apply(ctx, rawConfig) {
  const config = parseConfig(rawConfig, { baseDir: process.cwd() });
  const { gateway, tool } = createExternalTool(config, { ctx });
  const getDefinition = (toolName, agent) => {
    try { return ctx.tools.get(toolName, agent); } catch { return undefined; }
  };
  const decide = (exec) => classifyExecution(exec, getDefinition, config);
  let disposed = false;
  const install = () => {
    const captain = new CaptainToolGuard(config.captainGuard, {
      ctx,
      registryPath: config.registryPath,
    });
    const disposers = [];
    try {
      // Captain Tool Guard is Host-only. Register/arm its snapshot and watcher
      // lifecycle before any gateway callbacks, but check it at the very top of
      // both shared callbacks so a captain denial never enters gateway pending,
      // permit, dedupe or audit paths. When captainGuard.enabled is false the
      // class is inert and its disposer is a no-op.
      disposers.push(captain.start());
      disposers.push(ctx.tools.register(tool));
      if (config.guardEnabled || captain.enabled) {
        disposers.push(ctx.tools.guard((exec) => {
          if (captain.enabled) {
            const captainDenial = captain.decide(exec);
            if (captainDenial) return captain.guardDecision(captainDenial);
          }
          if (!config.guardEnabled) return undefined;
          const d = decide(exec);
          if (d.action === "allow") return undefined;
          if (d.action === "confirm") {
            // Only the one-shot handoff armed by this same exec's pre-execute
            // pass (after it consumed a persistent permit) can pass the
            // synchronous guard DSH runs after the pre-execute waterfall.
            const claim = gateway.claimDshGuardPass(exec, d);
            if (claim.ok) {
              if (gateway.recordGuardAllowed(exec, d, claim)) return undefined;
              gateway.recordGuardDenied(exec, { ...d, code: "AUDIT_UNAVAILABLE", requestId: claim.requestId, handoffReason: "GUARD_ALLOW_AUDIT_FAILED" });
              return { reason: "DSH 一次性许可已核验，但放行审计写入失败；本次未执行，fail-closed，请重新向用户确认。", info: { code: "AUDIT_UNAVAILABLE", policyLevel: "gray", ruleId: d.ruleId ?? null, requestId: claim.requestId, final: true } };
            }
            gateway.recordGuardDenied(exec, { ...d, code: "DSH_CONFIRMATION_REQUIRED", requestId: claim.requestId ?? null, handoffReason: claim.reason ?? null });
            return { reason: "DSH 灰名单工具未获有效的一次性重试许可，未执行；请通过主对话向用户确认。", info: { code: "DSH_CONFIRMATION_REQUIRED", policyLevel: "gray", ruleId: d.ruleId ?? null, ...(claim.requestId ? { requestId: claim.requestId } : {}) } };
          }
          gateway.recordGuardDenied(exec, d);
          return { reason: d.reason, info: { code: d.code, ...(d.ruleId ? { ruleId: d.ruleId } : {}) } };
        }));
        const off = ctx.on("tools/pre-execute", async (exec, next) => {
          if (captain.enabled) {
            const captainDenial = captain.decide(exec);
            if (captainDenial) return captain.preDecision(captainDenial);
          }
          if (!config.guardEnabled) return next();
          const d = decide(exec);
          if (d.action === "allow") return next();
          if (d.action === "confirm") {
            let handled;
            try { handled = await gateway.handleDshGray(exec, d); }
            catch (e) {
              return { kind: "deny", reason: "DSH 灰名单许可处理失败；未执行，fail-closed。请上报主对话。", info: { code: "INTERNAL_ERROR", final: true } };
            }
            if (handled.action === "allow") {
              // The handoff stays armed until the synchronous guard claims
              // it; it is revoked if downstream pre returns non-allow/throws.
              return gateway.withDshGuardPass(exec, d, next, handled);
            }
            return { kind: "deny", reason: handled.reason, info: handled.info ?? { code: handled.code, final: true } };
          }
          gateway.recordGuardDenied(exec, d);
          return { kind: "deny", reason: d.reason, info: { code: d.code } };
        });
        if (typeof off === "function") disposers.push(off);
      }
    } catch (e) {
      for (const d of disposers.reverse()) { try { d(); } catch {} }
      throw e;
    }
    return () => {
      if (disposed) return; disposed = true;
      for (const d of disposers.reverse()) { try { d(); } catch {} }
    };
  };
  if (typeof ctx.effect === "function") return ctx.effect(install);
  return install();
}

export default { name, inject, apply };
