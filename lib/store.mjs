import fs from "node:fs";
import path from "node:path";
import { GatewayError } from "./errors.mjs";

const STATE = "state.json";
function fresh() { return { schemaVersion: 1, requests: {}, freezes: {}, dshPermits: {} }; }
function isObject(x) { return !!x && typeof x === "object" && !Array.isArray(x); }
function validateState(s) {
  if (!isObject(s) || s.schemaVersion !== 1 || !isObject(s.requests) || !isObject(s.freezes)) {
    throw new GatewayError("STATE_CORRUPT", "网关持久状态结构损坏");
  }
  if (s.dshPermits === undefined) s.dshPermits = {};
  if (!isObject(s.dshPermits)) throw new GatewayError("STATE_CORRUPT", "网关 DSH 许可状态结构损坏");
  for (const [id, r] of Object.entries(s.requests)) {
    if (!isObject(r) || r.requestId !== id || !Number.isInteger(r.revision) || r.revision < 1 ||
        typeof r.status !== "string" || !isObject(r.input) || !isObject(r.origin) || !Array.isArray(r.supplements)) {
      throw new GatewayError("STATE_CORRUPT", "网关请求状态结构损坏");
    }
  }
  for (const [sid, f] of Object.entries(s.freezes)) {
    if (!isObject(f) || f.sessionId !== sid || typeof f.requestId !== "string" || !s.requests[f.requestId]) {
      throw new GatewayError("STATE_CORRUPT", "网关冻结状态结构损坏");
    }
  }
  for (const [id, p] of Object.entries(s.dshPermits)) {
    const req = s.requests[p?.requestId];
    if (!isObject(p) || p.requestId !== id || !req || req.type !== "dsh" ||
        typeof p.toolName !== "string" || !["main", "subagent"].includes(p.callerRole) ||
        typeof p.callerSessionId !== "string" || !/^[0-9a-f]{64}$/.test(p.fingerprint ?? "") ||
        !["active", "consumed", "expired"].includes(p.status) ||
        typeof p.issuedAt !== "string" || typeof p.expiresAt !== "string" ||
        !Number.isFinite(Date.parse(p.issuedAt)) || !Number.isFinite(Date.parse(p.expiresAt)) ||
        (p.consumedAt !== undefined && p.consumedAt !== null && (typeof p.consumedAt !== "string" || !Number.isFinite(Date.parse(p.consumedAt)))) ||
        (p.expiredAt !== undefined && p.expiredAt !== null && (typeof p.expiredAt !== "string" || !Number.isFinite(Date.parse(p.expiredAt))))) {
      throw new GatewayError("STATE_CORRUPT", "网关 DSH 一次性许可状态损坏");
    }
  }
  return s;
}
export class StateStore {
  constructor({ dir, now = () => new Date() }) {
    this.dir = dir; this.file = path.join(dir, STATE); this.now = now; this.chain = Promise.resolve();
  }
  exclusive(fn) {
    const run = this.chain.then(fn, fn);
    this.chain = run.then(() => undefined, () => undefined);
    return run;
  }
  load() {
    fs.mkdirSync(this.dir, { recursive: true });
    if (!fs.existsSync(this.file)) return fresh();
    let raw;
    try { raw = JSON.parse(fs.readFileSync(this.file, "utf8")); }
    catch (e) { throw new GatewayError("STATE_CORRUPT", "网关状态无法解析", { cause: String(e?.message || e) }); }
    return validateState(raw);
  }
  write(state) {
    validateState(state);
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
    const data = JSON.stringify(state, null, 2) + "\n";
    let fd;
    try {
      fd = fs.openSync(tmp, "w");
      fs.writeSync(fd, data, null, "utf8");
      fs.fsyncSync(fd);
      fs.closeSync(fd); fd = undefined;
      fs.renameSync(tmp, this.file);
    } catch (e) {
      if (fd !== undefined) try { fs.closeSync(fd); } catch {}
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
      throw new GatewayError("STATE_WRITE_FAILED", "网关状态写入失败，操作未完成", { cause: String(e?.message || e) });
    }
  }
  async init(audit) {
    return this.exclusive(() => {
      const existed = fs.existsSync(this.file);
      const s = this.load();
      let changed = false;
      for (const r of Object.values(s.requests)) {
        if (r.status === "EXECUTING") {
          r.status = "OUTCOME_UNKNOWN";
          r.result = { ok: false, failureCode: "OUTCOME_UNKNOWN", outcomeUnknown: true };
          r.error = { code: "OUTCOME_UNKNOWN", message: "网关在执行中重启；外部进程结果未知，禁止自动重试" };
          r.updatedAt = this.now().toISOString();
          r.revision++;
          changed = true;
          try { audit.append("outcome.unknown", { requestId: r.requestId, tool: r.input?.tool ?? null, reason: "RESTART_DURING_EXECUTION", final: true }); }
          catch (e) { throw new GatewayError("AUDIT_UNAVAILABLE", "无法记录重启时结果未知的请求；停止初始化", { cause: String(e?.message || e) }); }
        }
      }
      if (changed || !existed) this.write(s);
      return s;
    });
  }
  get() { return this.exclusive(() => this.load()); }
  read() { return this.exclusive(() => this.load()); }
  mutate(fn) {
    return this.exclusive(async () => {
      const s = this.load();
      const result = await fn(s);
      this.write(s);
      return result;
    });
  }
}
