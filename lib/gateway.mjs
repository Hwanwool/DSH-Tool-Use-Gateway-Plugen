import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { GatewayError } from "./errors.mjs";
import { Audit } from "./audit.mjs";
import { StateStore } from "./store.mjs";
import { Registry, applyRegistration, validateRegistration } from "./registry.mjs";
import { planRequest, verifyPlanUnchanged, stable, validateBindings, validateCwd } from "./planner.mjs";
import { placeholdersOf } from "./template.mjs";
import { runner as defaultRunner } from "./runner.mjs";
import { notifyMain } from "./notify.mjs";
import { evaluatePolicy, cliExecutableNames } from "./policy-rules.mjs";
import { dshArgumentInfo } from "./dsh-args.mjs";

export const RESULT_SCHEMA = "external-tool-gateway/result-v1";
const RUN_KEYS = new Set(["action", "tool", "scene", "bindings", "argv", "args", "cwd", "timeoutMs"]);
const QUERY_KEYS = new Set(["action", "query", "scene", "kind"]);
const STATUS_KEYS = new Set(["action", "requestId"]);
const RESOLVE_KEYS = new Set(["action", "requestId", "decision", "note", "supplement"]);
const RELEASE_KEYS = new Set(["action", "requestId", "note"]);
const SUPP_KEYS = new Set(["note", "clarification", "registration"]);
const CLAR_KEYS = new Set(["chosenTool", "chosenScene"]);
const TERMINAL = new Set(["SUCCEEDED", "GUI_LAUNCHED", "EXEC_FAILED", "TIMED_OUT", "REJECTED"]);
const INSTRUCTION = "这是网关冻结/pending 结果，不是可重试的参数错误。停止当前尝试；不得换命令、换工具、查询后绕过、自行修改登记库或下载。若你是子代理，立即向主对话上报 requestId 和摘要（AgentTeams 用 agent_teams_send_message 发给 captain），等待主对话向用户确认；仅主对话可 resolve_pending。";
// Lifetime of the in-process handoff between pre-execute (which consumed the
// persistent one-time permit) and the synchronous monotonic guard that runs
// later in the same Host pipeline. It is keyed by the Host's exact exec object
// and is deleted on first claim, so it can never outlive or leak across calls.
const DSH_GUARD_HANDOFF_TTL_MS = 30000;
const INSTRUCTION_DSH = "这是 DSH 灰名单的 pending/冻结结果，不是普通参数错误。首次调用未执行；主对话必须停下向用户确认。仅主对话可 approve/reject；approve 只登记一次性重试许可、不代执行，原调用方须以相同工具+相同规范化参数重试一次。子代理立即用 agent_teams_send_message 上报 captain 并停止重试；不得换工具/换参数、自行 resolve 或绕过。黑名单不可批准。";
const DSH_PENDING_REASON = "DSH_GRAY_CONFIRMATION";
function envelope(extra) { return { schema: RESULT_SCHEMA, ...extra }; }
function invalid(message, extra = {}) { throw new GatewayError("INVALID_ARGS", message, undefined, extra); }
function sameKeys(o, allowed) { return o && typeof o === "object" && !Array.isArray(o) && Object.keys(o).every((k) => allowed.has(k)); }
function uuidRequestId(s) { return typeof s === "string" && /^etg-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(s); }
function isoT(now) { return now().toISOString(); }
function argSummary(args) {
  const list = Array.isArray(args) ? args.map((x) => typeof x === "string" ? x : String(x)) : [];
  return { count: list.length, sha256: crypto.createHash("sha256").update(JSON.stringify(list)).digest("hex") };
}

export function identifyCaller(exec) {
  try {
    const agent = exec?.agent, session = agent?.session, h = session?.header;
    if (!agent || !session || !h || typeof h !== "object" || typeof h.id !== "string" || !h.id || h.id !== session.id || typeof session.id !== "string") {
      return { role: "unknown", reason: "exec.agent 或可信 runtime header 缺失/不一致" };
    }
    const depth = Number.isInteger(h.delegationDepth) && h.delegationDepth >= 0 ? h.delegationDepth : 0;
    const subagent = h.origin === "subagent" || depth > 0;
    return {
      role: subagent ? "subagent" : "main",
      sessionId: session.id,
      origin: typeof h.origin === "string" ? h.origin : null,
      delegationDepth: depth,
      parentSession: typeof h.parentSession === "string" && h.parentSession ? h.parentSession : null,
    };
  } catch { return { role: "unknown", reason: "读取调用者身份异常" }; }
}
function publicInput(input) { return { ...input }; }
function summarize(req, permit = null) {
  // Status summaries cross the Host tool-output boundary, which requires
  // lossless JSON.  Optional properties of a persisted result (notably
  // failureCode on a successful execution) may be absent; normalize every
  // optional leaf to null so no own property can carry `undefined`.
  const result = req.result ? {
    ok: req.result.ok ?? null,
    failureCode: req.result.failureCode ?? null,
    exitCode: req.result.exitCode ?? null,
    timedOut: req.result.timedOut ?? null,
  } : null;
  const isDsh = req.type === "dsh";
  return { requestId: req.requestId, type: isDsh ? "dsh" : "cli", pendingType: isDsh ? "dsh" : (req.plan ? "cli" : null),
    revision: req.revision ?? null, status: req.status ?? null, reasonCode: req.reasonCode ?? null,
    ruleId: req.ruleId ?? null, policyLevel: req.policyLevel ?? null,
    source: isDsh ? "dsh" : (req.plan?.source ?? req.source ?? null), argSummary: isDsh ? (req.argSummary ?? null) : argSummary(req.plan?.args ?? []),
    tool: isDsh ? (req.toolName ?? null) : (req.input?.tool ?? null), scene: isDsh ? null : (req.input?.scene ?? null), cwd: isDsh ? null : (req.input?.cwd ?? null),
    planComplete: !!req.plan, createdAt: req.createdAt ?? null, updatedAt: req.updatedAt ?? null,
    decision: req.decision ? { type: req.decision.type ?? null, at: req.decision.at ?? null } : null,
    ...(isDsh ? {
      permit: permit ? { status: permit.status ?? null, issuedAt: permit.issuedAt ?? null, expiresAt: permit.expiresAt ?? null, consumedAt: permit.consumedAt ?? null, expiredAt: permit.expiredAt ?? null } : null,
      // Persisted guard outcome for this request: null (no permit consumed
      // yet), "pending" (a permit was consumed and the in-process guard
      // handoff is armed, guard not yet observed; a crash leaves it pending
      // rather than pretending success), "allowed" (handoff claimed once,
      // dispatch may proceed), "denied" (guard refused; code carries the
      // reason) or "not_reached" (permit was consumed but a downstream
      // pre-execute listener denied/threw/asked).
      guard: req.guard ? { state: req.guard.state ?? null, at: req.guard.at ?? null, code: req.guard.code ?? null } : null,
    } : {}),
    notification: { state: req.notification?.state ?? "not-sent" },
    result };
}
function pendingError(req, reasonCode, instruction = INSTRUCTION) {
  const plan = req.plan;
  return new GatewayError("PENDING_CONFIRMATION", "该项操作需要用户确认；未执行。请把 requestId 交主对话向用户确认。", undefined, {
    ok: false, status: "pending_confirmation", requestId: req.requestId, revision: req.revision, reasonCode,
    tool: req.input?.tool ?? null, scene: req.input?.scene ?? null,
    realPath: plan?.realPath ?? null, type: plan?.type ?? null,
    candidates: Array.isArray(req.candidates) ? req.candidates.map((c) => c.name ?? c) : [],
    planSummary: plan ? { type: plan.type, realPath: plan.realPath, args: plan.args, cwd: plan.cwd, timeoutMs: plan.timeoutMs, scene: plan.scene } : null,
    ruleId: req.ruleId ?? null, policyLevel: req.policyLevel ?? null, source: req.plan?.source ?? null,
    argSummary: argSummary(req.plan?.args ?? []),
    ...(req.auditWarning ? { auditWarning: req.auditWarning } : {}),
    instruction, final: true,
  });
}
function dshPendingDecision(req, instruction = INSTRUCTION_DSH) {
  const who = req.origin?.role === "subagent"
    ? "若你是发起此次调用的子代理：已冻结，立即向主对话上报 requestId，不要重试。"
    : "请主对话立即停下并向用户确认；approve 只签发一次性重试许可，不代执行；reject 后不签发许可。";
  return {
    action: "deny", code: "PENDING_CONFIRMATION", reasonCode: req.reasonCode ?? DSH_PENDING_REASON,
    reason: `DSH 工具「${req.toolName}」命中灰名单，本次未执行。已创建 pending：requestId=${req.requestId}。${who} ${instruction}`,
    info: { code: "PENDING_CONFIRMATION", pendingType: "dsh", requestId: req.requestId, requestStatus: "PENDING_CONFIRMATION", reasonCode: req.reasonCode ?? DSH_PENDING_REASON, ruleId: req.ruleId ?? null, policyLevel: "gray", final: true, instruction },
  };
}
function errorResult(err, req, instruction = INSTRUCTION) {
  const base = req ? { requestId: req.requestId, requestStatus: req.status, ...(req.result ?? {}) } : {};
  return new GatewayError(err.code, err.message, err.details, { ...base, ...(err.extra ?? {}), instruction: err.extra?.instruction ?? instruction });
}
function resultStatus(code) {
  if (code === "TIMEOUT") return "TIMED_OUT";
  if (code === "EXECUTED_NONZERO" || code === "EXEC_FAILED" || code === "SPAWN_FAILED") return "EXEC_FAILED";
  return "FAILED";
}

export class Gateway {
  constructor(config, options = {}) {
    this.config = config;
    this.now = options.now ?? (() => new Date());
    this.runner = options.runner ?? defaultRunner;
    this.notifier = options.notifier ?? notifyMain;
    this.audit = options.audit ?? new Audit({ dir: config.auditDir, now: this.now });
    this.registry = options.registry ?? new Registry(config.registryPath);
    this.store = options.store ?? new StateStore({ dir: config.stateDir, now: this.now });
    this.ctx = options.ctx ?? null;
    // In-memory handoff from the async pre-execute listener (which consumed the
    // one-time permit) to the synchronous monotonic guard that DSH runs after
    // the whole pre-execute waterfall has resolved with "allow". Keyed by the
    // exact exec object so one call's approval can never be spent by another
    // call, a replay, or a concurrent identical retry. See claimDshGuardPass.
    this._dshPasses = new WeakMap();
    this.ready = this.store.init(this.audit).then(() => this.store.get());
    this.ready.catch(() => {});
  }
  async _state() { try { await this.ready; return await this.store.get(); } catch (e) { throw new GatewayError("STORAGE_UNAVAILABLE", "网关持久状态不可用；未执行", { cause: String(e?.message || e) }); } }
  async _audit(type, data) {
    const who = data.caller ?? data.origin ?? null;
    const common = {
      callerRole: data.callerRole ?? who?.role ?? (data.bySessionId ? "main" : null),
      callerSessionId: data.callerSessionId ?? who?.sessionId ?? data.bySessionId ?? null,
      rootSessionId: data.rootSessionId ?? (who?.role === "subagent" ? who?.parentSession ?? null : who?.sessionId ?? null),
      toolName: data.toolName ?? data.tool ?? null, type: data.type ?? null,
      registeredPath: data.registeredPath ?? null, realPath: data.realPath ?? null,
      scene: data.scene ?? null, exampleId: data.exampleId ?? null, argv: data.argv ?? null,
      cwd: data.cwd ?? null, exitCode: data.exitCode ?? null,
      decision: data.decision ?? (type.startsWith("decision.") ? type.slice("decision.".length) : null),
      decisionBy: data.decisionBy ?? data.bySessionId ?? null, reasonCode: data.reasonCode ?? null,
      code: data.code ?? null, outcome: data.outcome ?? null,
    };
    await this.audit.append(type, { at: isoT(this.now), ...common, ...data });
  }
  _callerOf(exec) { return identifyCaller(exec); }
  // Synchronous, bounded and fail-closed: an unavailable audit store must never
  // turn a guard denial into an allow. Never persist the complete shell/code.
  recordGuardDenied(exec, decision) {
    try {
      const caller = this._callerOf(exec);
      const args = exec?.arguments;
      let serialized = "";
      try { serialized = typeof args === "string" ? args : JSON.stringify(args ?? null) ?? ""; } catch { serialized = String(args ?? ""); }
      const candidate = typeof args?.command === "string" ? args.command : typeof args?.code === "string" ? args.code : typeof args?.script === "string" ? args.script : "";
      const argHash = crypto.createHash("sha256").update(serialized).digest("hex");
      this.audit.append("guard.denied", {
        at: isoT(this.now),
        callerRole: caller.role,
        callerSessionId: caller.sessionId ?? null,
        rootSessionId: caller.role === "subagent" ? (caller.parentSession ?? null) : (caller.sessionId ?? null),
        blockedTool: exec?.name ?? null,
        toolName: exec?.name ?? null,
        ruleId: decision?.ruleId ?? null,
        code: decision?.code ?? null,
        reasonCode: decision?.code ?? null,
        decision: "blocked",
        // Correlate a guard denial with the DSH request whose permit was
        // already consumed by this pre-execute pass; null for other guards.
        requestId: typeof decision?.requestId === "string" && decision.requestId ? decision.requestId : null,
        handoffReason: decision?.handoffReason ?? null,
        argHash,
        argLength: candidate.length,
        argSummary: null,
      });
      if (typeof decision?.requestId === "string" && decision.requestId) {
        this._noteDshGuardOutcome(decision.requestId, { state: "denied", at: isoT(this.now), code: decision?.code ?? null });
      }
      return true;
    } catch { return false; }
  }
  _dshPassKey(exec, decision) {
    const caller = identifyCaller(exec);
    if (!["main", "subagent"].includes(caller.role)) return null;
    const info = dshArgumentInfo(exec?.arguments ?? {});
    if (!info.ok || typeof exec?.name !== "string" || !exec.name) return null;
    return JSON.stringify([decision?.ruleId ?? "gray.dsh", caller.role, caller.sessionId, exec.name, info.sha256]);
  }
  /**
   * Record a guard outcome on the DSH request for status/diagnostics. The
   * guard itself stays synchronous; this mutation is queued on the store
   * mutex and failures are swallowed (the audit trail is authoritative).
   */
  _noteDshGuardOutcome(requestId, guard) {
    if (typeof requestId !== "string" || !requestId) return Promise.resolve(false);
    try {
      return this.store.mutate((d) => {
        const r = d.requests?.[requestId];
        if (!r || r.type !== "dsh") return false;
        r.guard = { state: guard?.state ?? null, at: guard?.at ?? null, code: guard?.code ?? null };
        r.updatedAt = guard?.at ?? r.updatedAt;
        r.revision = (r.revision ?? 1) + 1;
        return true;
      }).then(() => true, () => false);
    } catch { return Promise.resolve(false); }
  }
  _armDshPass(exec, decision, handled) {
    if ((typeof exec !== "object" && typeof exec !== "function") || exec === null) return null;
    const requestId = typeof handled?.requestId === "string" && handled.requestId ? handled.requestId : null;
    if (!requestId || handled?.permitConsumed !== true) return null;
    const key = this._dshPassKey(exec, decision);
    if (!key) return null;
    const info = dshArgumentInfo(exec.arguments ?? {});
    if (!info.ok) return null;
    const caller = identifyCaller(exec);
    let serialized = "";
    try { serialized = typeof exec.arguments === "string" ? exec.arguments : JSON.stringify(exec.arguments ?? null) ?? ""; } catch { serialized = ""; }
    const nowMs = this.now().getTime();
    const record = {
      state: "armed",
      key,
      requestId,
      argHash: crypto.createHash("sha256").update(serialized).digest("hex"),
      argSummary: info.argSummary,
      toolName: exec.name,
      ruleId: decision?.ruleId ?? "gray.dsh",
      callerRole: caller.role,
      callerSessionId: caller.sessionId ?? null,
      rootSessionId: caller.role === "subagent" ? (caller.parentSession ?? null) : (caller.sessionId ?? null),
      armedAt: nowMs,
      expiresAt: nowMs + DSH_GUARD_HANDOFF_TTL_MS,
    };
    this._dshPasses.set(exec, record);
    return record;
  }
  _revokeDshPass(exec, record) {
    if (this._dshPasses.get(exec) === record) this._dshPasses.delete(exec);
    if (record && record.state === "armed") record.state = "revoked";
  }
  /**
   * Run the rest of the pre-execute waterfall with an armed handoff for the
   * synchronous guard that DSH runs AFTER this waterfall resolves "allow".
   * The handoff must survive `next()` returning (the old finally-delete was
   * the bug); it is revoked here on any non-allow outcome or exception.
   */
  async withDshGuardPass(exec, decision, next, handled = {}) {
    const record = this._armDshPass(exec, decision, handled);
    if (!record) throw new GatewayError("INTERNAL_ERROR", "无法建立 DSH 一次性许可的 guard 交接，未执行。");
    let result;
    try {
      result = await next();
    } catch (e) {
      this._revokeDshPass(exec, record);
      try { await this._noteDshGuardOutcome(record.requestId, { state: "not_reached", at: isoT(this.now), code: "PRE_EXECUTE_THREW" }); } catch {}
      throw e;
    }
    if (result?.kind !== "allow") {
      this._revokeDshPass(exec, record);
      const rawKind = typeof result?.kind === "string" ? result.kind : "unknown";
      const kind = rawKind.toUpperCase().replace(/[^A-Z0-9_]/g, "_").slice(0, 24) || "UNKNOWN";
      try { await this._noteDshGuardOutcome(record.requestId, { state: "not_reached", at: isoT(this.now), code: `PRE_EXECUTE_${kind}` }); } catch {}
    }
    return result;
  }
  /**
   * Claim (and immediately delete) the armed handoff synchronously in
   * tools.guard(). Exactly one guard invocation can ever see it: the entry is
   * removed before any validation, and only a still-armed, unexpired record
   * whose full binding (ruleId, role, sessionId, tool, canonical arg hash)
   * still matches the exec's current decision is accepted. Missing handoff
   * (new Gateway instance/restart, different exec object) is fail-closed.
   */
  claimDshGuardPass(exec, decision) {
    if (exec === null || (typeof exec !== "object" && typeof exec !== "function")) return { ok: false, requestId: null, reason: "HANDOFF_MISSING" };
    const record = this._dshPasses.get(exec);
    if (!record) return { ok: false, requestId: null, reason: "HANDOFF_MISSING" };
    this._dshPasses.delete(exec);
    const fail = (reason) => ({ ok: false, requestId: record.requestId ?? null, reason });
    if (record.state !== "armed") return fail("HANDOFF_ALREADY_USED");
    const nowMs = this.now().getTime();
    if (!Number.isFinite(record.expiresAt) || nowMs > record.expiresAt) return fail("HANDOFF_EXPIRED");
    const key = this._dshPassKey(exec, decision);
    if (!key || key !== record.key) return fail("HANDOFF_BINDING_MISMATCH");
    record.state = "claimed";
    return {
      ok: true, requestId: record.requestId, argHash: record.argHash, argSummary: record.argSummary,
      toolName: record.toolName, ruleId: record.ruleId, callerRole: record.callerRole,
      callerSessionId: record.callerSessionId, rootSessionId: record.rootSessionId,
    };
  }
  /** Boolean compatibility wrapper around claimDshGuardPass (consumes once). */
  consumeDshGuardPass(exec, decision) {
    return this.claimDshGuardPass(exec, decision).ok === true;
  }
  /**
   * Synchronous, bounded audit for a guard that accepted the one-time handoff.
   * Returns false when the audit append failed; the guard then fails closed.
   */
  recordGuardAllowed(exec, decision, claim) {
    try {
      const caller = this._callerOf(exec);
      const at = isoT(this.now);
      this.audit.append("guard.allowed", {
        at,
        callerRole: caller.role,
        callerSessionId: caller.sessionId ?? null,
        rootSessionId: caller.role === "subagent" ? (caller.parentSession ?? null) : (caller.sessionId ?? null),
        toolName: exec?.name ?? null,
        ruleId: decision?.ruleId ?? null,
        code: null,
        decision: "allowed",
        requestId: claim?.requestId ?? null,
        argHash: claim?.argHash ?? null,
        argSummary: claim?.argSummary ?? null,
        mode: "one-time-permit",
      });
      this._noteDshGuardOutcome(claim?.requestId, { state: "allowed", at, code: null });
      return true;
    } catch { return false; }
  }
  /**
   * Async DSH-gray handler used by the Host pre-execute waterfall.
   * - no permit => persist pending, freeze subagent, notify/report, DENY;
   * - exact active permit => consume once before returning allow;
   * - reject/expiry/mismatch/second use never allow.
   * An approval never executes the Host tool; only the original caller's retry
   * through the pipeline can consume the permit.
   */
  async handleDshGray(exec, decision = {}) {
    const caller = identifyCaller(exec);
    if (!["main", "subagent"].includes(caller.role)) {
      return { action: "deny", code: "CALLER_UNIDENTIFIED", reason: "无法从可信 runtime header 识别调用者；DSH 灰名单未执行、未创建许可。", info: { code: "CALLER_UNIDENTIFIED", final: true } };
    }
    const name = exec?.name;
    const info = dshArgumentInfo(exec?.arguments ?? {});
    if (typeof name !== "string" || !name || !info.ok) {
      return { action: "deny", code: "ARGUMENTS_INVALID", reason: "DSH 灰名单调用缺少有效工具名/JSON 对象参数；直接拒绝，不创建 pending/许可。", info: { code: "ARGUMENTS_INVALID", final: true } };
    }
    const ruleId = decision?.ruleId ?? "gray.dsh";
    const fingerprint = crypto.createHash("sha256").update(`${name}\n${info.sha256}`).digest("hex");
    const nowDate = this.now(), nowMs = nowDate.getTime(), at = nowDate.toISOString();
    let outcome;
    try {
      outcome = await this.store.mutate((draft) => {
        const expired = [];
        for (const p of Object.values(draft.dshPermits ?? {})) {
          if (p.status === "active" && Date.parse(p.expiresAt) <= nowMs) {
            p.status = "expired"; p.expiredAt = at; expired.push({ ...p });
          }
        }
        // A frozen subagent cannot consume an older permit while another
        // gray call is awaiting the main conversation's decision.
        if (caller.role === "subagent" && draft.freezes[caller.sessionId]) {
          return { kind: "frozen", requestId: draft.freezes[caller.sessionId].requestId, expired };
        }
        let matched = null;
        for (const p of Object.values(draft.dshPermits ?? {})) {
          if (p.status === "active" && p.toolName === name && p.callerRole === caller.role && p.callerSessionId === caller.sessionId && p.fingerprint === fingerprint) {
            if (!matched || p.expiresAt < matched.expiresAt) matched = p;
          }
        }
        if (matched) {
          matched.status = "consumed"; matched.consumedAt = at;
          const req = draft.requests[matched.requestId];
          req.updatedAt = at; req.revision = (req.revision ?? 1) + 1;
          // The permit is spent here; whether the monotonic guard accepts the
          // one-shot handoff is recorded separately as req.guard so a consumed
          // but never-allowed request stays diagnosable.
          req.guard = { state: "pending", at, code: null };
          return { kind: "consume", permit: { ...matched }, req: { ...req, decision: { ...(req.decision ?? {}) } }, expired };
        }
        const dup = Object.values(draft.requests).find((r) => r.type === "dsh" && r.status === "PENDING_CONFIRMATION" &&
          r.origin?.role === caller.role && r.origin?.sessionId === caller.sessionId && r.toolName === name && r.argFingerprint === fingerprint);
        if (dup) return { kind: "pending", req: { ...dup }, duplicate: true, expired };
        const id = `etg-${crypto.randomUUID()}`;
        const req = {
          requestId: id, revision: 1, type: "dsh", status: "PENDING_CONFIRMATION", reasonCode: DSH_PENDING_REASON,
          ruleId, policyLevel: "gray", createdAt: at, updatedAt: at,
          origin: { role: caller.role, sessionId: caller.sessionId, parentSession: caller.parentSession ?? null, origin: caller.origin ?? null, delegationDepth: caller.delegationDepth ?? 0 },
          input: { tool: name }, toolName: name, argSummary: info.argSummary, argFingerprint: fingerprint,
          policyReason: decision?.reason ?? null, plan: null, candidates: null, source: "dsh", decision: null,
          supplements: [], result: null, notification: { state: "not-sent" },
        };
        draft.requests[id] = req;
        if (caller.role === "subagent") draft.freezes[caller.sessionId] = { requestId: id, sessionId: caller.sessionId, createdAt: at, reason: DSH_PENDING_REASON };
        return { kind: "pending", req: { ...req }, duplicate: false, expired };
      });
    } catch (e) {
      return { action: "deny", code: "STORAGE_UNAVAILABLE", reason: "网关持久状态不可用；DSH 灰名单未执行、未创建可重试许可。请上报主对话，不得绕过。", info: { code: "STORAGE_UNAVAILABLE", final: true } };
    }
    for (const p of outcome.expired ?? []) {
      try { await this._audit("dsh.permit.expired", { requestId: p.requestId, type: "dsh", toolName: p.toolName, callerRole: p.callerRole, callerSessionId: p.callerSessionId, ruleId, policyLevel: "gray", expiredAt: at, final: true }); } catch {}
    }
    if (outcome.kind === "consume") {
      try {
        await this._audit("dsh.permit.consumed", {
          requestId: outcome.permit.requestId, type: "dsh", caller: { role: caller.role, sessionId: caller.sessionId, parentSession: caller.parentSession ?? null },
          toolName: name, tool: name, scene: null, ruleId: outcome.req.ruleId, policyLevel: "gray",
          source: "dsh", argSummary: info.argSummary, final: true,
        });
      } catch {
        return { action: "deny", code: "AUDIT_UNAVAILABLE", reason: "一次性许可已被核验并消费，但消费审计写入失败；本次仍未执行，不能重试同一调用，须重新向用户确认。", info: { code: "AUDIT_UNAVAILABLE", pendingType: "dsh", requestId: outcome.permit.requestId, permitConsumed: true, final: true } };
      }
      return { action: "allow", pendingType: "dsh", requestId: outcome.permit.requestId, permitConsumed: true };
    }
    if (outcome.kind === "frozen") {
      try { await this._audit("dsh.caller.frozen", { requestId: outcome.requestId, type: "dsh", caller: { role: caller.role, sessionId: caller.sessionId }, toolName: name, tool: name, argSummary: info.argSummary, code: "CALLER_FROZEN", policyLevel: "gray" }); } catch {}
      return { action: "deny", code: "CALLER_FROZEN", reason: `调用者已因 DSH 待确认请求 ${outcome.requestId} 冻结；本次未执行，不得重试、换参数/工具或自行 resolve，等待主对话处理。`, info: { code: "CALLER_FROZEN", pendingType: "dsh", requestId: outcome.requestId, status: "caller_frozen", final: true, instruction: INSTRUCTION_DSH } };
    }
    const req = outcome.req;
    if (outcome.duplicate) {
      try { await this._audit("dsh.request.duplicate", { requestId: req.requestId, type: "dsh", caller: { role: caller.role, sessionId: caller.sessionId }, toolName: name, argSummary: info.argSummary, policyLevel: "gray" }); } catch {}
      return dshPendingDecision(req);
    }
    let auditWarning = null;
    try {
      await this._audit("dsh.request.created", {
        requestId: req.requestId, type: "dsh", revision: 1, caller: { role: caller.role, sessionId: caller.sessionId, parentSession: caller.parentSession ?? null },
        toolName: name, tool: name, scene: null, reasonCode: DSH_PENDING_REASON, ruleId, policyLevel: "gray",
        source: "dsh", argSummary: info.argSummary, policyReason: req.policyReason, final: false,
      });
    } catch { auditWarning = "AUDIT_UNAVAILABLE"; }
    if (auditWarning) {
      try { await this.store.mutate((d) => { const r = d.requests[req.requestId]; if (r) { r.auditWarning = auditWarning; r.updatedAt = at; } }); } catch {}
    }
    if (!auditWarning) await this._notify(req, caller);
    const denied = dshPendingDecision(req);
    if (auditWarning) { denied.reason += "\n审计当前不可用；在恢复前不得执行，主对话须向用户确认后重新发起。"; denied.info.auditWarning = auditWarning; }
    return denied;
  }
  async handle(args, exec) {
    const caller = identifyCaller(exec);
    if (caller.role === "unknown") {
      try { await this._audit("caller.unidentified", { reason: caller.reason }); } catch {}
      throw new GatewayError("CALLER_UNIDENTIFIED", "无法从可信 runtime header 识别调用者；不执行、不生成可批准计划。", undefined, { reason: caller.reason, final: true });
    }
    const action = typeof args?.action === "string" ? args.action : null;
    if (action === "resolve") {
      if (caller.role !== "main") {
        try { await this._audit("resolve.denied", { requestId: args?.requestId ?? null, caller: { role: caller.role, sessionId: caller.sessionId } }); } catch {}
        throw new GatewayError("RESOLVE_NOT_MAIN", "只有主对话可以 approve/reject/supplement；子代理与未知会话一律拒绝。");
      }
      return this._resolve(args, exec, caller);
    }
    // release/dismiss is a main-conversation-only lifecycle action, checked at
    // the same pre-freeze layer as resolve. A frozen subagent must not be able
    // to clear its own (or another caller's) historical freeze.
    if (action === "release" || action === "dismiss") {
      if (caller.role !== "main") {
        try { await this._audit("release.denied", { requestId: args?.requestId ?? null, action, caller: { role: caller.role, sessionId: caller.sessionId } }); } catch {}
        throw new GatewayError("RELEASE_NOT_MAIN", "只有主对话可以 release/dismiss 清除已拒绝请求的历史冻结；子代理与未知会话一律拒绝。");
      }
      return this._release(args, caller);
    }
    let state = await this._state();
    if (caller.role === "subagent" && state.freezes[caller.sessionId]) {
      const requestId = state.freezes[caller.sessionId].requestId;
      try { await this._audit("caller.frozen", { requestId, caller: { role: caller.role, sessionId: caller.sessionId }, action }); } catch {}
      throw new GatewayError("CALLER_FROZEN", "子代理因外部工具待确认已冻结；所有 external_tool 调用均被拒绝，等待主对话向用户确认。", undefined, { status: "caller_frozen", requestId, final: true, instruction: INSTRUCTION });
    }
    if (action === "run") return this._run(args, exec, caller);
    if (action === "query") return this._query(args, caller);
    if (action === "status") return this._status(args, caller);
    if (action === null || args?.action === undefined) invalid("action 必填：query | run | status | resolve | release | dismiss", { allowedActions: ["query", "run", "status", "resolve", "release", "dismiss"] });
    throw new GatewayError("UNKNOWN_ACTION", "未知 external_tool action，未执行。", undefined, { allowedActions: ["query", "run", "status", "resolve", "release", "dismiss"] });
  }
  async _query(args, caller) {
    if (!sameKeys(args, QUERY_KEYS)) invalid("query 含未知字段或结构非法");
    if (args.query !== undefined && (typeof args.query !== "string" || args.query.length > 256)) invalid("query 必须是 <=256 字符字符串");
    if (args.scene !== undefined && (typeof args.scene !== "string" || !args.scene.trim() || args.scene.length > 256)) invalid("scene 非法");
    if (args.kind !== undefined && !["all", "tool", "examples", "locations", "drill"].includes(args.kind)) invalid("kind 非法");
    let snapshot;
    try { snapshot = this.registry.snapshot(); } catch (e) { throw new GatewayError("REGISTRY_UNAVAILABLE", "exe-path 登记库不可用；不猜测、不自动初始化、不绕过。", { cause: String(e?.message || e) }); }
    const q = String(args.query ?? "").trim().toLowerCase();
    const matchesText = (t) => !q || [t.name, t.purpose, t.aliases].some((x) => String(x ?? "").toLowerCase().includes(q))
      || snapshot.examples.some((e) => e.tool_name.toLowerCase() === t.name.toLowerCase() && (e.scene.toLowerCase().includes(q) || e.template.toLowerCase().includes(q)));
    const tools = snapshot.tools.filter(matchesText).slice(0, 50).map((t) => {
      let realPath = null; try { realPath = fs.realpathSync.native(t.path); if (realPath.startsWith("\\\\?\\")) realPath = realPath.slice(4); } catch {}
      return { ...t, realPath, examples: snapshot.examples.filter((e) => e.tool_name.toLowerCase() === t.name.toLowerCase()).filter((e) => args.scene === undefined || e.scene === args.scene).map((e) => {
        let placeholders = [], planCompatible = false;
        try { placeholders = placeholdersOf(e.template); planCompatible = true; } catch {}
        return { id: e.id, scene: e.scene, template: e.template, placeholders, planCompatible };
      }) };
    });
    if (args.scene !== undefined && tools.length && tools.every((t) => !t.examples.length)) { /* explicit scene filter may yield none */ }
    let locations = snapshot.locations;
    if (q) locations = locations.filter((l) => [l.name, l.aliases, l.purpose].some((x) => String(x ?? "").toLowerCase().includes(q)));
    const out = envelope({ ok: true, status: "query_result", kind: "registry", tools, examples: tools.flatMap((t) => t.examples.map((e) => ({ tool: t.name, ...e }))), locations: locations.slice(0, 50) });
    try { await this._audit("query.succeeded", { caller: { role: caller.role, sessionId: caller.sessionId }, query: args.query ?? null, scene: args.scene ?? null, returnedTools: tools.length }); }
    catch (e) { throw new GatewayError("AUDIT_UNAVAILABLE", "查询审计写入失败；按 fail-closed 不返回外部工具资料。", { cause: String(e?.message || e) }); }
    return out;
  }
  async _status(args, caller) {
    const state = await this._state();
    if (!sameKeys(args, STATUS_KEYS)) invalid("status 含未知字段或结构非法");
    if (args.requestId === undefined) {
      const all = Object.values(state.requests);
      const own = (caller.role === "main" ? all : all.filter((r) => r.origin?.sessionId === caller.sessionId))
        .map((r) => summarize(r, state.dshPermits?.[r.requestId] ?? null));
      try { await this._audit("status.listed", { caller: { role: caller.role, sessionId: caller.sessionId }, count: own.length }); } catch (e) { throw new GatewayError("AUDIT_UNAVAILABLE", "状态审计写入失败", { cause: String(e?.message || e) }); }
      return envelope({ ok: true, status: "status", requests: own });
    }
    if (!uuidRequestId(args.requestId)) invalid("requestId 必须是 etg-<uuid>（status/resolve 必填）");
    const req = state.requests[args.requestId];
    if (!req || (caller.role === "subagent" && req.origin?.sessionId !== caller.sessionId)) throw new GatewayError("REQUEST_NOT_FOUND", "请求不存在或不属于当前调用者。");
    try { await this._audit("status.viewed", { requestId: req.requestId, caller: { role: caller.role, sessionId: caller.sessionId } }); } catch (e) { throw new GatewayError("AUDIT_UNAVAILABLE", "状态审计写入失败", { cause: String(e?.message || e) }); }
    // Single-request status must use the same public projection as the list.
    // A raw DSH request contains an internal argument fingerprint and permit
    // record, while lacking the public tool/pendingType/source projection.
    // Keep the established raw CLI view, but never expose raw DSH internals.
    if (req.type === "dsh") {
      const permit = state.dshPermits?.[req.requestId] ? { ...state.dshPermits[req.requestId] } : null;
      return envelope({ ok: true, status: "status", request: summarize(req, permit) });
    }
    const plan = req.plan ? { ...req.plan, args: [...req.plan.args], argv: [...req.plan.argv] } : null;
    return envelope({ ok: true, status: "status", request: { ...req, plan } });
  }
  _validateRun(args, exec, caller) {
    if (!sameKeys(args, RUN_KEYS)) invalid("run 含未知字段或结构非法；不接受 command/cmd/path 等替换字段");
    if (typeof args.tool !== "string" || !args.tool.trim() || args.tool.length > 256 || args.tool.includes("\0")) invalid("tool 必须是 1..256 字符工具名/别名");
    if (args.scene !== undefined && (typeof args.scene !== "string" || !args.scene.trim() || args.scene.length > 256)) invalid("scene 必须是非空字符串");
    if (args.bindings !== undefined) validateBindings(args.bindings);
    if (args.args !== undefined && args.argv !== undefined) invalid("args 与 argv 是同一显式参数向量的别名，不可同时提供");
    const explicitArgv = args.argv !== undefined ? args.argv : args.args;
    if (explicitArgv !== undefined && (!Array.isArray(explicitArgv) || explicitArgv.some((a) => typeof a !== "string"))) invalid("argv（别名 args）必须是字符串数组，允许空数组");
    if (explicitArgv !== undefined && (args.scene !== undefined || args.bindings !== undefined)) invalid("显式 argv（别名 args）不能与 scene/bindings 预设同时提供");
    if (args.timeoutMs !== undefined && (!Number.isInteger(args.timeoutMs) || args.timeoutMs < 1000 || args.timeoutMs > this.config.maxTimeoutMs)) invalid(`timeoutMs 必须是 1000..${this.config.maxTimeoutMs} 的整数`);
    const fallback = exec?.agent?.session?.header?.cwd ?? exec?.agent?.session?.header?.workingDirectory ?? process.cwd();
    const cwdInfo = validateCwd(args.cwd, fallback);
    const input = { tool: args.tool.trim(), ...(args.scene !== undefined ? { scene: args.scene } : {}), ...(args.bindings !== undefined ? { bindings: args.bindings } : {}), ...(explicitArgv !== undefined ? { argv: [...explicitArgv] } : {}), cwd: cwdInfo.cwd, timeoutMs: args.timeoutMs ?? this.config.defaultTimeoutMs };
    return input;
  }
  _makePlan(input) {
    let snapshot;
    try { snapshot = this.registry.snapshot(); }
    catch (e) { return { registryUnavailable: true, reasonCode: "REGISTRY_UNAVAILABLE", plan: null, input, detail: String(e?.message || e) }; }
    try {
      const p = planRequest({ registry: snapshot, toolName: input.tool, scene: input.scene, bindings: input.bindings, argv: input.argv, cwd: input.cwd, timeoutMs: input.timeoutMs, config: this.config });
      return { ...p, snapshot };
    } catch (e) {
      if (e instanceof GatewayError) throw e;
      return { auto: false, reasonCode: "EXAMPLE_UNSUPPORTED", plan: null, input };
    }
  }
  _cliPolicy(plan) {
    if (!plan || plan.type !== "cli") return null;
    return evaluatePolicy(this.config.policyTable, {
      kind: "cli", toolName: plan.toolName,
      executableNames: cliExecutableNames(plan.toolName, plan.realPath),
      args: plan.args,
    });
  }
  async _run(args, exec, caller) {
    const input = this._validateRun(args, exec, caller);
    let p;
    try { p = this._makePlan(input); }
    catch (e) { throw errorResult(e, null, e.code === "INVALID_ARGS" ? "修正参数后本项仍须按 pending 流程确认。" : INSTRUCTION); }
    if (p.registryUnavailable) {
      // Registry outage is a pending/frozen condition, never an invitation to initialize or guess.
      p = { auto: false, reasonCode: "REGISTRY_UNAVAILABLE", plan: null, input };
    }
    if (p.policyLevel === "black") {
      const code = p.policyCode ?? "EXTERNAL_TOOL_REQUIRED";
      const summary = argSummary(p.plan?.args ?? input.argv ?? []);
      try {
        await this._audit("policy.denied", { stage: "run", tool: input.tool, ruleId: p.ruleId, policyLevel: "black", source: p.plan?.source ?? null, argSummary: summary, cwd: input.cwd });
      } catch {}
      throw new GatewayError(code, p.policyReason ?? "命中策略黑名单，未执行。", undefined, {
        ok: false, status: "blocked", code, blockedTool: input.tool, ruleId: p.ruleId, policyLevel: "black",
        source: p.plan?.source ?? null, argSummary: summary, final: true,
      });
    }
    const fingerprint = crypto.createHash("sha256").update(stable(input)).digest("hex");
    let result;
    try {
      result = await this.store.mutate((draft) => {
        if (caller.role === "subagent" && draft.freezes[caller.sessionId]) {
          throw new GatewayError("CALLER_FROZEN", "子代理已冻结；拒绝任何新的 external_tool 调用。", undefined, { requestId: draft.freezes[caller.sessionId].requestId, status: "caller_frozen", final: true });
        }
        if (caller.role === "main" && !p.auto) {
          const dup = Object.values(draft.requests).find((r) => r.status === "PENDING_CONFIRMATION" && r.origin?.sessionId === caller.sessionId && r.fingerprint === fingerprint);
          if (dup) return { request: dup, duplicate: true };
        }
        const id = `etg-${crypto.randomUUID()}`;
        const at = isoT(this.now);
        const status = p.auto ? "EXECUTING" : "PENDING_CONFIRMATION";
        const source = p.plan?.source ?? null;
        const req = { requestId: id, revision: 1, status, reasonCode: p.auto ? null : p.reasonCode, ruleId: p.ruleId ?? null, policyLevel: p.policyLevel ?? null, policyReason: p.policyReason ?? null, source, createdAt: at, updatedAt: at, origin: { role: caller.role, sessionId: caller.sessionId, parentSession: caller.parentSession ?? null, origin: caller.origin ?? null, delegationDepth: caller.delegationDepth ?? 0 }, input: publicInput(input), fingerprint, plan: p.plan ?? null, candidates: p.candidates ?? null, decision: p.auto ? { type: "approve", auto: true, bySessionId: null, at, note: source === "example" ? "matched registered CLI example" : "registered CLI explicit argv default-allow" } : null, supplements: [], result: null, notification: { state: "not-sent" } };
        draft.requests[id] = req;
        if (caller.role === "subagent" && !p.auto) draft.freezes[caller.sessionId] = { requestId: id, sessionId: caller.sessionId, createdAt: at, reason: p.reasonCode };
        return { request: req, duplicate: false };
      });
    } catch (e) {
      if (e instanceof GatewayError) throw e;
      throw new GatewayError("STORAGE_UNAVAILABLE", "网关持久状态写入失败；未执行，子代理保持未解冻。", { cause: String(e?.message || e) });
    }
    const req = result.request;
    if (result.duplicate) {
      try { await this._audit("request.duplicate", { requestId: req.requestId, caller: { role: caller.role, sessionId: caller.sessionId } }); } catch {}
      throw pendingError(req, req.reasonCode);
    }
    if (p.auto) return this._executeAuto(req);
    const common = { requestId: req.requestId, caller: { role: caller.role, sessionId: caller.sessionId }, reasonCode: req.reasonCode, ruleId: req.ruleId, policyLevel: req.policyLevel, source: req.plan?.source ?? null, argSummary: argSummary(req.plan?.args ?? []), tool: input.tool, scene: input.scene ?? null };
    let auditWarning;
    try { await this._audit("request.created", { ...common, revision: 1, planFingerprint: req.plan?.fingerprint ?? null, candidates: req.candidates, argv: req.plan?.argv ?? null, cwd: input.cwd }); }
    catch { auditWarning = "AUDIT_UNAVAILABLE"; }
    if (auditWarning) {
      req.auditWarning = auditWarning;
      try { await this.store.mutate((d) => { const r = d.requests[req.requestId]; r.updatedAt = isoT(this.now); r.auditWarning = auditWarning; }); } catch {}
    }
    if (!auditWarning) await this._notify(req, caller);
    throw pendingError(req, req.reasonCode, auditWarning ? INSTRUCTION + "\n审计当前不可用；在恢复之前必须由主对话向用户确认，禁止执行。" : INSTRUCTION);
  }
  async _notify(req, caller) {
    if (caller.role !== "subagent") {
      req.notification = { state: "not-required" };
      return;
    }
    if (this.config.notifyMainSteer === false) {
      req.notification = { state: "disabled" };
      return;
    }
    try { await this._audit("notification.attempted", { requestId: req.requestId, caller, toolName: req.input.tool, scene: req.input.scene ?? null, reasonCode: req.reasonCode, ruleId: req.ruleId ?? null, source: req.type === "dsh" ? "dsh" : (req.plan?.source ?? null) }); } catch {}
    let notice;
    try { notice = await this.notifier({ ctx: this.ctx, request: req, caller, summary: summarize(req), now: this.now }); }
    catch (e) { notice = { state: "failed", reason: String(e?.message || e) }; }
    if (!notice || typeof notice !== "object") notice = { state: "unavailable", reason: "notifier returned no result" };
    if (!["enqueued", "unavailable", "failed"].includes(notice.state)) notice = { state: "failed", reason: "invalid notifier result" };
    if (caller.role === "subagent") {
      try { await this.store.mutate((d) => { if (d.requests[req.requestId]) d.requests[req.requestId].notification = notice; }); req.notification = notice; } catch {}
      try { await this._audit(notice.state === "enqueued" ? "notification.enqueued" : notice.state === "unavailable" ? "notification.unavailable" : "notification.failed", { requestId: req.requestId, state: notice.state, targetSessionId: notice.targetSessionId ?? null, reason: notice.reason ?? null }); } catch {}
    } else { req.notification = { state: "not-required" }; }
  }
  async _finish(req, status, result, failureCode = null) {
    const at = isoT(this.now);
    result.ok = status === "SUCCEEDED" || status === "GUI_LAUNCHED";
    if (failureCode) result.failureCode = failureCode;
    try {
      await this.store.mutate((d) => { const r = d.requests[req.requestId]; if (r) { r.status = status; r.result = result; r.updatedAt = at; r.revision = (r.revision ?? 1) + 1; } });
    } catch (e) {
      try { await this._audit("storage.error", { requestId: req.requestId, phase: "execution.finalize", status, cause: String(e?.message || e) }); } catch {}
      throw new GatewayError("STORAGE_UNAVAILABLE", "进程已返回，但无法写入最终状态；重启恢复会标记 OUTCOME_UNKNOWN，不得自动重跑。", { status: "running", requestId: req.requestId, ...result }, { requestId: req.requestId, ...result, final: true });
    }
    try { await this._audit("execution.finished", { requestId: req.requestId, toolName: req.input.tool, tool: req.input.tool, scene: req.input.scene ?? req.plan?.scene ?? null, type: req.plan?.type ?? null, source: req.plan?.source ?? req.source ?? null, ruleId: req.ruleId ?? null, policyLevel: req.policyLevel ?? null, argSummary: argSummary(req.plan?.args ?? []), registeredPath: req.plan?.registeredPath ?? null, realPath: req.plan?.realPath ?? null, exampleId: req.plan?.exampleId ?? null, argv: req.plan?.argv ?? null, cwd: req.input.cwd, status, outcome: failureCode ?? (status === "SUCCEEDED" ? "EXECUTED_OK" : status), exitCode: result.exitCode ?? null, signal: result.signal ?? null, timedOut: !!result.timedOut, durationMs: result.durationMs ?? null, pid: result.pid ?? null }); }
    catch (e) { try { await this._audit("storage.error", { requestId: req.requestId, phase: "execution.finished.audit", cause: String(e?.message || e) }); } catch {} throw new GatewayError("AUDIT_UNAVAILABLE", "执行结束后审计写入失败；结果已落盘，但不得自动重跑或把状态当作成功。", { outcomeUnknown: false }, { requestId: req.requestId, status: status.toLowerCase(), ...result }); }
    return { req, result, status };
  }
  _execResponse(req, result, status) {
    const base = envelope({ ok: true, status: status === "GUI_LAUNCHED" ? "gui_launched" : "executed", code: status === "GUI_LAUNCHED" ? "GUI_LAUNCHED" : "EXECUTED_OK", requestId: req.requestId, requestStatus: status, exitCode: result.exitCode ?? null, signal: result.signal ?? null, timedOut: !!result.timedOut, durationMs: result.durationMs ?? null, stdout: result.stdout ?? "", stderr: result.stderr ?? "", stdoutTruncated: !!result.stdoutTruncated, stderrTruncated: !!result.stderrTruncated, pid: result.pid ?? null, outcomeUnknown: false });
    return base;
  }
  _execFailure(req, result, status, failureCode) {
    const code = failureCode ?? (result.timedOut ? "TIMEOUT" : result.exitCode !== null && result.exitCode !== undefined && result.exitCode !== 0 ? "EXECUTED_NONZERO" : "EXEC_FAILED");
    const message = code === "TIMEOUT" ? "已登记程序执行超时并被终止。" : code === "EXECUTED_NONZERO" ? "已登记程序返回非零退出码。" : "已登记程序执行失败。";
    return new GatewayError(code, message, undefined, { ok: false, status: "exec_failed", requestStatus: status, requestId: req.requestId, exitCode: result.exitCode ?? null, signal: result.signal ?? null, timedOut: !!result.timedOut, durationMs: result.durationMs ?? null, stdout: result.stdout ?? "", stderr: result.stderr ?? "", stdoutTruncated: !!result.stdoutTruncated, stderrTruncated: !!result.stderrTruncated, pid: result.pid ?? null, outcomeUnknown: false, instruction: "执行已终结，不得自动重跑。非零退出/超时结果已记入请求与审计；请如实向用户报告。" });
  }
  async _executeAuto(req) {
    const common = { requestId: req.requestId, caller: req.origin, auto: true, toolName: req.input.tool, tool: req.input.tool, scene: req.input.scene ?? req.plan?.scene ?? null, type: req.plan?.type ?? null, source: req.plan?.source ?? null, ruleId: req.ruleId ?? null, policyLevel: req.policyLevel ?? null, argSummary: argSummary(req.plan?.args ?? []), registeredPath: req.plan?.registeredPath ?? null, realPath: req.plan?.realPath ?? null, exampleId: req.plan?.exampleId ?? null, argv: req.plan?.argv ?? null, cwd: req.input.cwd };
    try { await this._audit("request.created", { ...common, revision: 1, planFingerprint: req.plan?.fingerprint ?? null }); await this._audit("execution.started", common); }
    catch (e) {
      try { await this.store.mutate((d) => { const r = d.requests[req.requestId]; if (r) { r.status = "FAILED"; r.result = { ok: false, failureCode: "AUDIT_UNAVAILABLE", auditUnavailable: true }; r.updatedAt = isoT(this.now); } }); } catch {}
      throw new GatewayError("AUDIT_UNAVAILABLE", "审计不可用，未启动已登记程序；已阻止本次执行。", { cause: String(e?.message || e) }, { requestId: req.requestId, requestStatus: "FAILED", final: true });
    }
    try { verifyPlanUnchanged(req.plan, this.registry.snapshot()); }
    catch (e) {
      await this.store.mutate((d) => { const r = d.requests[req.requestId]; if (r) { r.status = "FAILED"; r.result = { ok: false, failureCode: "EXECUTABLE_CHANGED" }; r.updatedAt = isoT(this.now); } });
      throw errorResult(e, req);
    }
    let raw;
    try { raw = await this.runner.runArgv({ file: req.plan.realPath, args: req.plan.args, cwd: req.plan.cwd, timeoutMs: req.input.timeoutMs, maxOutputBytes: this.config.maxOutputBytes, killGraceMs: this.config.killGraceMs }); }
    catch (e) { raw = { exitCode: null, signal: null, stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false, durationMs: 0, timedOut: false, spawnError: String(e?.message || e) }; }
    const spawnedAt = isoT(this.now);
    let failureCode = raw.timedOut ? "TIMEOUT" : raw.spawnError ? "EXEC_FAILED" : raw.exitCode === 0 ? null : raw.exitCode === null || raw.exitCode === undefined ? "EXEC_FAILED" : "EXECUTED_NONZERO";
    const status = failureCode === "TIMEOUT" ? "TIMED_OUT" : failureCode ? "EXEC_FAILED" : "SUCCEEDED";
    const result = { exitCode: raw.exitCode ?? null, signal: raw.signal ?? null, timedOut: !!raw.timedOut, durationMs: raw.durationMs ?? 0, stdout: raw.stdout ?? "", stderr: raw.stderr ?? "", stdoutTruncated: !!raw.stdoutTruncated, stderrTruncated: !!raw.stderrTruncated, spawnError: raw.spawnError ?? null, spawnedAt, outcomeUnknown: false };
    const done = await this._finish(req, status, result, failureCode);
    try { await this._audit("auto.finished", { requestId: req.requestId, status, code: failureCode ?? "EXECUTED_OK", exitCode: result.exitCode }); } catch {}
    if (status !== "SUCCEEDED") throw this._execFailure(done.req, done.result, status, failureCode);
    return this._execResponse(done.req, done.result, status);
  }
  async _resolve(args, exec, caller) {
    if (!sameKeys(args, RESOLVE_KEYS)) invalid("resolve 含未知字段或结构非法");
    if (!uuidRequestId(args.requestId)) invalid("requestId 必须是 etg-<uuid>（resolve 必填）");
    if (args.decision === "supplement") {
      if (!args.supplement || typeof args.supplement !== "object" || Array.isArray(args.supplement) || !sameKeys(args.supplement, SUPP_KEYS)) throw new GatewayError("SUPPLEMENT_INVALID", "supplement 字段类型/未知字段非法");
      return this._supplement(args, caller);
    }
    if (!["approve", "reject"].includes(args.decision)) invalid("decision 必须是 approve | reject | supplement");
    if (args.note !== undefined && (typeof args.note !== "string" || args.note.length > 4000)) invalid("note 必须是最长 4000 字符字符串");
    if (args.decision === "approve") return this._approve(args, caller);
    return this._reject(args, caller);
  }
  async _reject(args, caller) {
    const state = await this._state();
    const old = state.requests[args.requestId];
    if (!old) throw new GatewayError("REQUEST_NOT_FOUND", "请求不存在。");
    if (old.status !== "PENDING_CONFIRMATION") throw new GatewayError("ALREADY_RESOLVED", "请求已经不是 pending；拒绝不会重放或改变已作出的决定。若该请求为 REJECTED 且仍有历史冻结，请由主对话调用 action=release/dismiss 清除。", { requestId: old.requestId, status: old.status });
    const at = isoT(this.now), nextRev = old.revision + 1;
    try { await this._audit("decision.rejected", { requestId: old.requestId, bySessionId: caller.sessionId, note: args.note ?? null, revision: nextRev }); }
    catch (e) { throw new GatewayError("AUDIT_UNAVAILABLE", "拒绝决定审计写入失败；请求保持 pending，子代理保持冻结。", { cause: String(e?.message || e) }); }
    const releasedSessions = [];
    const req = await this.store.mutate((d) => {
      const r = d.requests[old.requestId]; if (!r || r.status !== "PENDING_CONFIRMATION") throw new GatewayError("ALREADY_RESOLVED", "请求状态已变化。");
      r.decision = { type: "reject", bySessionId: caller.sessionId, at, note: args.note ?? null }; r.status = "REJECTED"; r.revision = nextRev; r.updatedAt = at;
      // Rejecting the request ends the confirmation flow: remove only the
      // freeze(s) attributable to this request in the same atomic state write.
      // Other requests' freezes, permits and the original rejection facts are
      // untouched; no retry is authorized by clearing the freeze.
      for (const [sid, f] of Object.entries(d.freezes)) {
        if (f.requestId === r.requestId) { delete d.freezes[sid]; releasedSessions.push(sid); }
      }
      return r;
    });
    if (releasedSessions.length) {
      try {
        await this._audit("caller.unfrozen", {
          requestId: req.requestId, type: req.type === "dsh" ? "dsh" : "cli", bySessionId: caller.sessionId,
          callerSessions: releasedSessions, decision: "reject", outcome: "RELEASED",
          freezeCleared: releasedSessions.length, reasonCode: "REQUEST_REJECTED", final: true,
        });
      } catch {}
    }
    return envelope({ ok: true, status: "resolution", requestId: req.requestId, requestStatus: req.status, revision: req.revision, decision: req.decision });
  }
  async _release(args, caller) {
    if (!sameKeys(args, RELEASE_KEYS)) invalid("release/dismiss 含未知字段或结构非法");
    if (!uuidRequestId(args.requestId)) invalid("requestId 必须是 etg-<uuid>（release/dismiss 必填）");
    if (args.note !== undefined && (typeof args.note !== "string" || args.note.length > 4000)) invalid("note 必须是最长 4000 字符字符串");
    const initial = await this._state();
    const pre = initial.requests[args.requestId];
    if (!pre) throw new GatewayError("REQUEST_NOT_FOUND", "请求不存在。", undefined, { requestId: args.requestId });
    if (pre.status !== "REJECTED") {
      throw new GatewayError("RELEASE_NOT_REJECTED", "仅已是终态 REJECTED 的请求可以 release/dismiss 清除对应的历史冻结；当前状态不允许。", undefined, { requestId: pre.requestId, status: pre.status });
    }
    let outcome;
    try {
      // Hold the state mutex across recheck -> audit -> atomic write, so
      // concurrent release calls cannot double-report or clear a newer freeze.
      outcome = await this.store.exclusive(async () => {
        const draft = this.store.load();
        const r = draft.requests[args.requestId];
        if (!r) throw new GatewayError("REQUEST_NOT_FOUND", "请求不存在。", undefined, { requestId: args.requestId });
        if (r.status !== "REJECTED") {
          throw new GatewayError("RELEASE_NOT_REJECTED", "仅已是终态 REJECTED 的请求可以 release/dismiss 清除对应的历史冻结；当前状态不允许。", undefined, { requestId: r.requestId, status: r.status });
        }
        const sessions = Object.entries(draft.freezes).filter(([, f]) => f.requestId === r.requestId).map(([sid]) => sid);
        const at = isoT(this.now);
        const alreadyReleased = sessions.length === 0;
        const event = {
          requestId: r.requestId, type: r.type === "dsh" ? "dsh" : "cli",
          toolName: r.type === "dsh" ? (r.toolName ?? null) : (r.input?.tool ?? null),
          callerRole: "main", callerSessionId: caller.sessionId, rootSessionId: caller.sessionId,
          bySessionId: caller.sessionId, decisionBy: caller.sessionId, revision: r.revision, decision: "release",
          outcome: alreadyReleased ? "NOOP" : "RELEASED", freezeCleared: sessions.length,
          alreadyReleased, note: args.note ?? null, releasedAt: at, final: true,
        };
        try { await this._audit("decision.release", event); }
        catch (e) { throw new GatewayError("AUDIT_UNAVAILABLE", "解冻审计写入失败；未清除任何冻结。", { cause: String(e?.message || e) }); }
        if (sessions.length) {
          for (const sid of sessions) delete draft.freezes[sid];
          try { this.store.write(draft); }
          catch (e) {
            try { await this._audit("freeze.release.failed", { ...event, outcome: "STORAGE_FAILED", freezeCleared: 0, alreadyReleased: false, reasonCode: e?.code ?? "STORAGE_UNAVAILABLE" }); } catch {}
            throw new GatewayError("STORAGE_UNAVAILABLE", "解冻状态写入失败；未清除任何冻结。", { cause: String(e?.message || e) });
          }
        }
        return { req: r, sessions, alreadyReleased };
      });
    } catch (e) {
      if (e instanceof GatewayError) throw e;
      throw new GatewayError("STORAGE_UNAVAILABLE", "解冻状态读取/写入失败；未清除任何冻结。", { cause: String(e?.message || e) });
    }
    return envelope({
      ok: true, status: "released", requestId: outcome.req.requestId,
      requestStatus: outcome.req.status, revision: outcome.req.revision,
      released: outcome.sessions.length > 0, freezeCleared: outcome.sessions.length,
      alreadyReleased: outcome.alreadyReleased,
    });
  }
  async _approve(args, caller) {
    const state = await this._state();
    const old = state.requests[args.requestId];
    if (!old) throw new GatewayError("REQUEST_NOT_FOUND", "请求不存在。");
    if (old.status === "REJECTED") throw new GatewayError("ALREADY_RESOLVED", "请求已被拒绝，终态不可批准或执行。", { requestId: old.requestId, status: old.status });
    if (old.status !== "PENDING_CONFIRMATION") return this._idempotent(old);
    if (old.type === "dsh") return this._approveDsh(args, caller, old);
    if (!old.plan || old.plan.complete !== true) throw new GatewayError("PLAN_INCOMPLETE", "该 pending 尚无可执行的完整计划；先由用户补充信息，不可批准执行。", undefined, { requestId: old.requestId, revision: old.revision, reasonCode: old.reasonCode });
    let snapshot;
    try { snapshot = this.registry.snapshot(); verifyPlanUnchanged(old.plan, snapshot); }
    catch (e) { throw new GatewayError(e.code === "EXECUTABLE_CHANGED" ? "EXECUTABLE_CHANGED" : "REGISTRY_UNAVAILABLE", e.code === "EXECUTABLE_CHANGED" ? "批准前复核失败：登记/真实路径/模板/指纹已变化；请求仍保持 pending。请重新向用户展示。" : "登记库不可用，未批准。", { cause: String(e?.message || e) }, { requestId: old.requestId }); }
    // Execution-path policy recheck: an approval can only override gray
    // (confirmation) rules, never a black rule. The same table as guard/planner.
    const currentPolicy = this._cliPolicy(old.plan);
    if (currentPolicy?.level === "black") {
      try { await this._audit("policy.denied", { stage: "approve", tool: old.input?.tool ?? old.plan.toolName, ruleId: currentPolicy.rule.id, policyLevel: "black", requestId: old.requestId, source: old.plan.source ?? null, argSummary: argSummary(old.plan.args ?? []) }); } catch {}
      const code = currentPolicy.rule.code ?? "EXTERNAL_TOOL_REQUIRED";
      throw new GatewayError(code, currentPolicy.rule.reason, undefined, { ok: false, status: "blocked", code, blockedTool: old.input?.tool ?? old.plan.toolName, ruleId: currentPolicy.rule.id, policyLevel: "black", requestId: old.requestId, source: old.plan.source ?? null, argSummary: argSummary(old.plan.args ?? []), final: true });
    }
    const at = isoT(this.now), rev = old.revision + 1;
    try { await this._audit("decision.approved", { requestId: old.requestId, bySessionId: caller.sessionId, note: args.note ?? null, revision: rev, planFingerprint: old.plan.fingerprint }); }
    catch (e) { throw new GatewayError("AUDIT_UNAVAILABLE", "批准决定审计写入失败；请求仍 pending，子代理未解冻，未执行。", { cause: String(e?.message || e) }); }
    let approved;
    try {
      approved = await this.store.mutate((d) => {
        const r = d.requests[old.requestId]; if (!r) throw new GatewayError("REQUEST_NOT_FOUND", "请求不存在。");
        if (r.status !== "PENDING_CONFIRMATION") return { stale: r };
        r.decision = { type: "approve", bySessionId: caller.sessionId, at, note: args.note ?? null }; r.status = "APPROVED"; r.revision = rev; r.updatedAt = at;
        for (const [sid, f] of Object.entries(d.freezes)) if (f.requestId === r.requestId) delete d.freezes[sid];
        return { req: r, stale: null };
      });
    } catch (e) { throw new GatewayError("STORAGE_UNAVAILABLE", "批准状态落盘失败；请求仍 pending，子代理未解冻，未执行。", { cause: String(e?.message || e) }); }
    if (approved.stale) return this._idempotent(approved.stale);
    const req = approved.req;
    const startedData = { requestId: req.requestId, bySessionId: caller.sessionId, toolName: req.input.tool, scene: req.input.scene ?? req.plan.scene ?? null, source: req.plan.source ?? req.source ?? null, ruleId: req.ruleId ?? null, policyLevel: req.policyLevel ?? null, argSummary: argSummary(req.plan.args ?? []), argv: req.plan.argv, cwd: req.plan.cwd, realPath: req.plan.realPath, registeredPath: req.plan.registeredPath ?? null, exampleId: req.plan.exampleId ?? null, type: req.plan.type, kind: req.plan.type === "gui" ? "gui" : "cli", timeoutMs: req.input.timeoutMs };
    try { await this._audit("execution.started", startedData); }
    catch (e) { throw new GatewayError("AUDIT_UNAVAILABLE", "执行开始审计写入失败；决定已落盘但未启动程序。不得自动重试或重放执行。", { cause: String(e?.message || e) }, { requestId: req.requestId, status: "approved_not_started", alreadyDecided: true }); }
    try {
      await this.store.mutate((d) => { const r = d.requests[req.requestId]; if (!r) throw new Error("request disappeared"); if (r.status === "APPROVED") { r.status = "EXECUTING"; r.startedAt = isoT(this.now); r.updatedAt = r.startedAt; r.revision++; } });
    } catch (e) { throw new GatewayError("STORAGE_UNAVAILABLE", "执行状态落盘失败；未启动程序。请求已批准但不得自动重跑。", { cause: String(e?.message || e) }, { requestId: req.requestId, status: "approved_not_started" }); }
    if (req.plan.type === "gui") return this._runGui(req);
    return this._runCli(req);
  }
  async _approveDsh(args, caller, old) {
    const at = this.now().toISOString();
    const expiresAt = new Date(this.now().getTime() + this.config.dshPermitTtlMs).toISOString();
    const rev = old.revision + 1;
    try {
      await this._audit("decision.approved", {
        requestId: old.requestId, type: "dsh", bySessionId: caller.sessionId, note: args.note ?? null, revision: rev,
        toolName: old.toolName, decision: "approve", argSummary: old.argSummary, permitExpiresAt: expiresAt,
        policyLevel: "gray", ruleId: old.ruleId ?? null, source: "dsh", mode: "one-time-permit",
      });
    } catch (e) {
      throw new GatewayError("AUDIT_UNAVAILABLE", "批准决定审计写入失败；请求仍 pending，未签发许可，子代理保持冻结。", { cause: String(e?.message || e) }, { requestId: old.requestId });
    }
    let approved;
    try {
      approved = await this.store.mutate((d) => {
        const r = d.requests[old.requestId];
        if (!r) throw new GatewayError("REQUEST_NOT_FOUND", "请求不存在。");
        if (r.status !== "PENDING_CONFIRMATION" || r.type !== "dsh") return { stale: r };
        r.decision = { type: "approve", bySessionId: caller.sessionId, at, note: args.note ?? null, mode: "one-time-permit", permitExpiresAt: expiresAt };
        r.status = "APPROVED"; r.revision = rev; r.updatedAt = at;
        d.dshPermits[old.requestId] = {
          requestId: old.requestId, toolName: r.toolName, callerRole: r.origin.role, callerSessionId: r.origin.sessionId,
          fingerprint: r.argFingerprint, status: "active", issuedAt: at, expiresAt, consumedAt: null, expiredAt: null,
        };
        for (const [sid, f] of Object.entries(d.freezes)) if (f.requestId === r.requestId) delete d.freezes[sid];
        return { req: { ...r, decision: { ...r.decision } }, permit: { ...d.dshPermits[old.requestId] }, stale: null };
      });
    } catch (e) {
      if (e instanceof GatewayError) throw e;
      throw new GatewayError("STORAGE_UNAVAILABLE", "一次性许可落盘失败；请求仍 pending，子代理未解冻，原 DSH 工具未执行。", { cause: String(e?.message || e) });
    }
    if (approved.stale) return this._idempotent(approved.stale);
    const permit = approved.permit;
    try {
      await this._audit("dsh.permit.issued", {
        requestId: old.requestId, type: "dsh", bySessionId: caller.sessionId, toolName: old.toolName, tool: old.toolName,
        callerRole: permit.callerRole, callerSessionId: permit.callerSessionId, ruleId: old.ruleId ?? null,
        policyLevel: "gray", argSummary: old.argSummary, issuedAt: permit.issuedAt, expiresAt: permit.expiresAt, source: "dsh", mode: "one-time-permit",
      });
    } catch (e) {
      // Fail closed: an unaudited permit must not become usable.
      try { await this.store.mutate((d) => { const p = d.dshPermits[old.requestId]; if (p && p.status === "active") { p.status = "expired"; p.expiredAt = this.now().toISOString(); } }); } catch {}
      throw new GatewayError("AUDIT_UNAVAILABLE", "许可签发审计失败；许可已作废，未执行原 DSH 工具。不得重试旧许可，须重新向用户确认。", { cause: String(e?.message || e) }, { requestId: old.requestId, permitExpired: true, final: true });
    }
    return envelope({
      ok: true, status: "resolution", pendingType: "dsh", type: "dsh", requestId: old.requestId,
      requestStatus: "APPROVED", revision: rev, decision: approved.req.decision,
      permit: { status: permit.status, issuedAt: permit.issuedAt, expiresAt: permit.expiresAt },
      alreadyDecided: false,
      message: "已记录一次性重试许可，未执行原 DSH 工具。只有原调用方重试完全相同的工具+规范化参数时可使用一次；过期、已用或任何不匹配都会重新进入 pending。",
    });
  }
  _idempotent(req) {
    if (req.type === "dsh") {
      if (req.status === "REJECTED") throw new GatewayError("ALREADY_RESOLVED", "请求已被拒绝，未签发许可，终态不可批准或重试。", { requestId: req.requestId, status: req.status });
      if (req.status === "APPROVED") return envelope({ ok: true, status: "resolution", pendingType: "dsh", type: "dsh", requestId: req.requestId, requestStatus: "APPROVED", revision: req.revision, decision: req.decision, alreadyDecided: true, pending: true, message: "请求已批准；重复 approve 是幂等 no-op，不重新签发或延长一次性许可，也不代执行。" });
      return envelope({ ok: true, status: "resolution", pendingType: "dsh", type: "dsh", requestId: req.requestId, requestStatus: req.status, revision: req.revision, decision: req.decision, alreadyDecided: true, pending: false });
    }
    if (req.status === "APPROVED" || req.status === "EXECUTING") return envelope({ ok: true, status: "resolution", requestId: req.requestId, requestStatus: req.status, alreadyDecided: true, pending: req.status === "APPROVED" });
    if (req.status === "REJECTED") throw new GatewayError("ALREADY_RESOLVED", "请求已被拒绝。", { requestId: req.requestId, status: req.status });
    if (req.status === "SUCCEEDED" || req.status === "GUI_LAUNCHED") return { ...this._execResponse(req, req.result, req.status), alreadyDecided: true };
    const e = this._execFailure(req, req.result ?? {}, req.status, req.result?.failureCode);
    e.extra.alreadyDecided = true;
    throw e;
  }
  async _runCli(req) {
    await this._verifyBeforeSpawn(req);
    let raw;
    try { raw = await this.runner.runArgv({ file: req.plan.realPath, args: req.plan.args, cwd: req.plan.cwd, timeoutMs: req.input.timeoutMs, maxOutputBytes: this.config.maxOutputBytes, killGraceMs: this.config.killGraceMs }); }
    catch (e) { raw = { exitCode: null, signal: null, stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false, durationMs: 0, timedOut: false, spawnError: String(e?.message || e) }; }
    const spawnedAt = isoT(this.now);
    const failureCode = raw.timedOut ? "TIMEOUT" : raw.spawnError ? "EXEC_FAILED" : raw.exitCode === 0 ? null : raw.exitCode === null || raw.exitCode === undefined ? "EXEC_FAILED" : "EXECUTED_NONZERO";
    const status = failureCode === "TIMEOUT" ? "TIMED_OUT" : failureCode ? "EXEC_FAILED" : "SUCCEEDED";
    const result = { exitCode: raw.exitCode ?? null, signal: raw.signal ?? null, timedOut: !!raw.timedOut, durationMs: raw.durationMs ?? 0, stdout: raw.stdout ?? "", stderr: raw.stderr ?? "", stdoutTruncated: !!raw.stdoutTruncated, stderrTruncated: !!raw.stderrTruncated, spawnError: raw.spawnError ?? null, spawnedAt, outcomeUnknown: false };
    const done = await this._finish(req, status, result, failureCode);
    if (status !== "SUCCEEDED") throw this._execFailure(done.req, done.result, status, failureCode);
    return this._execResponse(done.req, done.result, status);
  }
  async _runGui(req) {
    await this._verifyBeforeSpawn(req);
    let raw;
    try { raw = await this.runner.runGui({ file: req.plan.realPath, args: req.plan.args, cwd: req.plan.cwd }); }
    catch (e) { raw = { error: String(e?.message || e) }; }
    const at = isoT(this.now);
    if (raw.error) {
      const result = { exitCode: null, signal: null, timedOut: false, durationMs: 0, stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false, spawnError: raw.error, spawnedAt: at, outcomeUnknown: false };
      const done = await this._finish(req, "EXEC_FAILED", result, "EXEC_FAILED");
      throw this._execFailure(done.req, done.result, "EXEC_FAILED", "EXEC_FAILED");
    }
    const result = { exitCode: null, signal: null, timedOut: false, durationMs: 0, stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false, spawnedAt: at, pid: raw.pid ?? null, outcomeUnknown: false, gui: true };
    const done = await this._finish(req, "GUI_LAUNCHED", result, null);
    return this._execResponse(done.req, done.result, "GUI_LAUNCHED");
  }
  async _verifyBeforeSpawn(req) {
    try {
      const snapshot = this.registry.snapshot();
      if (req.plan.type === "cli") verifyPlanUnchanged(req.plan, snapshot);
      else {
        const tool = snapshot.tools.find((t) => t.name.toLowerCase() === String(req.plan.toolName).toLowerCase());
        if (!tool || tool.type !== "gui" || tool.path !== req.plan.registeredPath) throw new GatewayError("EXECUTABLE_CHANGED", "GUI 登记在批准后发生变化");
        let real; try { real = fs.realpathSync.native(tool.path); } catch { throw new GatewayError("EXECUTABLE_CHANGED", "GUI 程序已不存在"); }
        if (real.startsWith("\\\\?\\")) real = real.slice(4);
        if (real !== req.plan.realPath) throw new GatewayError("EXECUTABLE_CHANGED", "GUI 真实路径已变化");
      }
    } catch (e) {
      const code = e?.code === "EXECUTABLE_CHANGED" ? "EXECUTABLE_CHANGED" : "REGISTRY_UNAVAILABLE";
      const result = { ok: false, exitCode: null, signal: null, timedOut: false, durationMs: 0, stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false, failureCode: code, outcomeUnknown: false };
      try { await this._finish(req, "FAILED", result, code); } catch {}
      throw new GatewayError(code, "启动前复核失败：登记/路径/范例已变化；程序未启动，批准作废，须重新向用户展示。", { cause: String(e?.message || e) }, { ok: false, status: "exec_failed", requestId: req.requestId, ...result, final: true });
    }
  }
  async _supplement(args, caller) {
    const state = await this._state();
    const old = state.requests[args.requestId];
    if (!old) throw new GatewayError("REQUEST_NOT_FOUND", "请求不存在。");
    if (old.type === "dsh") throw new GatewayError("SUPPLEMENT_INVALID", "DSH 灰名单 pending 只保存工具名/参数摘要与一次性许可，不接受登记或澄清 supplement；请由主对话 approve 或 reject。");
    if (old.status !== "PENDING_CONFIRMATION") throw new GatewayError("ALREADY_RESOLVED", "非 pending 请求不能 supplement。", { requestId: old.requestId, status: old.status });
    const s = args.supplement;
    if (!Object.keys(s).length) invalid("supplement 不能为空对象");
    if (s.note !== undefined && (typeof s.note !== "string" || !s.note.trim() || s.note.length > 4000)) throw new GatewayError("SUPPLEMENT_INVALID", "supplement.note 必须是 1..4000 字符字符串");
    let clar = null;
    if (s.clarification !== undefined) {
      if (!s.clarification || typeof s.clarification !== "object" || Array.isArray(s.clarification) || !Object.keys(s.clarification).length || !sameKeys(s.clarification, CLAR_KEYS)) throw new GatewayError("SUPPLEMENT_INVALID", "clarification 仅可含 chosenTool/chosenScene 且非空");
      for (const [k, v] of Object.entries(s.clarification)) if (typeof v !== "string" || !v.trim() || v.length > 256) throw new GatewayError("SUPPLEMENT_INVALID", `${k} 必须是非空字符串`);
      clar = s.clarification;
    }
    if (!s.note && !clar && !s.registration) invalid("supplement 至少要提供 note、clarification 或 registration");
    if (s.registration !== undefined && clar) throw new GatewayError("SUPPLEMENT_INVALID", "一次 supplement 不能混合登记修改与澄清选择");
    const at = isoT(this.now), rev = old.revision + 1;
    let newInput = { ...old.input };
    if (clar) {
      if (clar.chosenTool !== undefined) {
        const candidates = old.candidates ?? [];
        if (!["AMBIGUOUS_TOOL", "UNREGISTERED"].includes(old.reasonCode) || (candidates.length && !candidates.some((c) => c.toLowerCase() === clar.chosenTool.toLowerCase()))) throw new GatewayError("SUPPLEMENT_INVALID", "chosenTool 不在该请求的候选集合中");
        newInput.tool = candidates.find((c) => c.toLowerCase() === clar.chosenTool.toLowerCase()) ?? clar.chosenTool;
      }
      if (clar.chosenScene !== undefined) newInput.scene = clar.chosenScene;
      if (newInput.scene !== undefined) {
        const snapped = this.registry.snapshot();
        const selected = snapped.tools.find((t) => t.name.toLowerCase() === newInput.tool.toLowerCase() || String(t.aliases).split(/[,，、]/).some((a) => a.trim().toLowerCase() === newInput.tool.toLowerCase()));
        if (!selected || !snapped.examples.some((e) => e.tool_name.toLowerCase() === selected.name.toLowerCase() && e.scene === newInput.scene)) throw new GatewayError("SUPPLEMENT_INVALID", "chosenScene 不是选定登记工具已登记的范例情景");
      }
    }
    let regResult = null;
    if (s.registration) {
      // Registration is persisted only after the full strict validation + transaction succeeds.
      const reg = s.registration;
      if (reg.mode === "create") {
        const names = this.registry.snapshot().tools;
        if (names.some((t) => t.name.toLowerCase() === String(reg.name ?? "").toLowerCase() || String(t.aliases).split(/[,，、]/).some((a) => a.trim().toLowerCase() === String(reg.name ?? "").toLowerCase()))) throw new GatewayError("SUPPLEMENT_INVALID", "create 的 name 已作为名称/别名存在");
      }
      try {
        validateRegistration(reg, { dbPath: this.config.registryPath, allowedExtensions: this.config.allowedExecutableExtensions, now: this.now, requestId: old.requestId });
      } catch (e) {
        if (e instanceof GatewayError) throw e;
        throw new GatewayError("SUPPLEMENT_INVALID", String(e?.message || e));
      }
      try { await this._audit("decision.supplement", { requestId: old.requestId, bySessionId: caller.sessionId, revision: rev, mode: reg.mode ?? null, name: reg.name ?? null, note: s.note ?? null, registrationHash: crypto.createHash("sha256").update(stable(reg)).digest("hex") }); }
      catch (e) { throw new GatewayError("AUDIT_UNAVAILABLE", "补充决定审计失败；未修改登记库或状态。", { cause: String(e?.message || e) }); }
      regResult = applyRegistration({ reg, dbPath: this.config.registryPath, backupDir: path.join(this.config.stateDir, "backups"), allowedExtensions: this.config.allowedExecutableExtensions, now: this.now, requestId: old.requestId });
      // If the application has an explicit tool selection, a newly registered tool may become the requested tool.
      if (reg.mode === "create" && old.reasonCode === "UNREGISTERED" && old.input.tool.toLowerCase() === String(reg.name).toLowerCase()) newInput.tool = reg.name;
    } else {
      try { await this._audit("decision.supplement", { requestId: old.requestId, bySessionId: caller.sessionId, revision: rev, note: s.note ?? null, clarification: clar }); }
      catch (e) { throw new GatewayError("AUDIT_UNAVAILABLE", "补充决定审计失败；未修改 pending 状态。", { cause: String(e?.message || e) }); }
    }
    let replanned = null, reasonCode = old.reasonCode;
    if (clar || regResult || newInput.tool !== old.input.tool) {
      try {
        replanned = this._makePlan(newInput);
        reasonCode = replanned.auto ? (regResult ? "REGISTRATION_RESOLVED" : clar ? "CLARIFICATION_RESOLVED" : old.reasonCode) : replanned.reasonCode;
      }
      catch (e) { throw new GatewayError("SUPPLEMENT_INVALID", e.message, e.details); }
    }
    let patched;
    try {
      patched = await this.store.mutate((d) => {
        const r = d.requests[old.requestId]; if (!r || r.status !== "PENDING_CONFIRMATION") throw new GatewayError("ALREADY_RESOLVED", "pending 状态已变化。");
        const sup = { at, bySessionId: caller.sessionId, ...(s.note ? { note: s.note } : {}), ...(clar ? { clarification: clar, applied: true } : {}), ...(regResult ? { registration: { mode: s.registration.mode, name: s.registration.name, backup: path.basename(regResult.backup), beforeCount: regResult.beforeCount, afterCount: regResult.afterCount } } : {}) };
        r.supplements = [...(r.supplements ?? []), sup]; r.revision = rev; r.updatedAt = at; r.decision = { type: "supplement", bySessionId: caller.sessionId, at, note: s.note ?? null };
        if (clar || regResult || newInput.tool !== old.input.tool) {
          r.input = newInput; r.reasonCode = reasonCode;
          if (replanned && !replanned.registryUnavailable) {
            r.plan = replanned.plan ?? null; r.candidates = replanned.candidates ?? null;
            r.ruleId = replanned.ruleId ?? null; r.policyLevel = replanned.policyLevel ?? null; r.policyReason = replanned.policyReason ?? null;
            r.source = replanned.plan?.source ?? null;
          }
        }
        if (regResult && (newInput.tool !== old.input.tool)) { r.input = newInput; }
        r.fingerprint = crypto.createHash("sha256").update(stable({ original: old.fingerprint, supplement: rev, clar: clar ?? null, registration: regResult ? old.requestId : null })).digest("hex");
        return r;
      });
    } catch (e) { if (e instanceof GatewayError) throw e; throw new GatewayError("STORAGE_UNAVAILABLE", "补充后的状态写入失败；登记库可能的修改不可静默回滚", { cause: String(e?.message || e), registration: regResult ? { backup: regResult.backup, beforeHash: regResult.beforeHash, afterHash: regResult.afterHash } : null }); }
    try { await this._audit("supplement.committed", { requestId: old.requestId, revision: rev, registration: regResult ? { backup: path.basename(regResult.backup), beforeHash: regResult.beforeHash, afterHash: regResult.afterHash } : null }); } catch {}
    return envelope({ ok: true, status: "supplemented", requestId: patched.requestId, revision: patched.revision, requestStatus: patched.status, reasonCode: patched.reasonCode, planComplete: !!patched.plan, candidates: patched.candidates, planSummary: patched.plan ? { type: patched.plan.type, realPath: patched.plan.realPath, args: patched.plan.args, cwd: patched.plan.cwd, scene: patched.plan.scene } : null, registration: regResult ? { backup: path.basename(regResult.backup), beforeCount: regResult.beforeCount, afterCount: regResult.afterCount, beforeHash: regResult.beforeHash, afterHash: regResult.afterHash } : null, message: "补充已记录；请求仍为 pending，必须重新向用户展示并明确确认，才能 approve。" });
  }
}
