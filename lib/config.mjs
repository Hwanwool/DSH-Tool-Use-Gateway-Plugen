import path from "node:path";
import os from "node:os";
import { GatewayError } from "./errors.mjs";
import { isDangerousToolName } from "./policy.mjs";
import { loadPolicyTable } from "./policy-db.mjs";
import {
  CAPTAIN_GUARD_DEFAULT_LOG_FILE,
  CAPTAIN_GUARD_DEFAULT_STATE_DIR,
} from "./captain-guard.mjs";

export const DEFAULT_CONFIG = Object.freeze({
  registryPath: path.join(os.homedir(), ".dsh", "skills", "exe-path", "tools.db"),
  stateDir: path.join(os.homedir(), ".dsh", "logs", "external-tool-gateway"),
  guardEnabled: true,
  defaultTimeoutMs: 300000,
  maxTimeoutMs: 1800000,
  maxOutputBytes: 1048576,
  killGraceMs: 1500,
  allowedExecutableExtensions: [".exe", ".com"],
  notifyMainSteer: true,
  allowedExtraTools: [],
  deniedExtraTools: [],
  dshPermitTtlMs: 300000,
  captainGuard: Object.freeze({
    enabled: true,
    logEnabled: true,
    stateDir: CAPTAIN_GUARD_DEFAULT_STATE_DIR,
    logPath: path.join(path.join(os.homedir(), ".dsh", "logs", "external-tool-gateway"), CAPTAIN_GUARD_DEFAULT_LOG_FILE),
    allowTools: Object.freeze([]),
  }),
});
const KEYS = new Set(Object.keys(DEFAULT_CONFIG));
function absolute(v, key, base, fallback) {
  if (v === undefined) return fallback;
  if (typeof v !== "string" || !v.trim() || v.includes("\0")) throw new GatewayError("CONFIG_INVALID", `${key} 必须是非空本地路径`);
  const p = path.isAbsolute(v) ? path.normalize(v) : path.resolve(base || process.cwd(), v);
  if (p.startsWith("\\\\?\\") || p.startsWith("\\\\.\\")) throw new GatewayError("CONFIG_INVALID", `${key} 不允许设备路径`);
  return p;
}
export function parseConfig(raw = {}, { baseDir = process.cwd() } = {}) {
  if (raw == null) raw = {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new GatewayError("CONFIG_INVALID", "插件配置必须是对象");
  for (const k of Object.keys(raw)) if (!KEYS.has(k)) throw new GatewayError("CONFIG_INVALID", `未知配置项 ${k}`);
  const out = { ...DEFAULT_CONFIG };
  out.registryPath = absolute(raw.registryPath, "registryPath", baseDir, DEFAULT_CONFIG.registryPath);
  out.stateDir = absolute(raw.stateDir, "stateDir", baseDir, DEFAULT_CONFIG.stateDir);
  out.auditDir = path.join(out.stateDir, "audit");
  for (const k of ["guardEnabled"]) if (raw[k] !== undefined) {
    if (typeof raw[k] !== "boolean") throw new GatewayError("CONFIG_INVALID", `${k} 必须是布尔值`);
    out[k] = raw[k];
  }
  for (const k of ["defaultTimeoutMs", "maxTimeoutMs", "maxOutputBytes", "killGraceMs"]) {
    if (raw[k] === undefined) continue;
    const n = raw[k];
    if (!Number.isSafeInteger(n) || n < 0 || n === 0) throw new GatewayError("CONFIG_INVALID", `${k} 必须是正整数`);
    if (k === "maxOutputBytes" && (n < 1024 || n > 16 * 1024 * 1024)) throw new GatewayError("CONFIG_INVALID", "maxOutputBytes 必须在 1024..16777216 之间");
    if (k === "defaultTimeoutMs" && (n < 1000 || n > 1800000)) throw new GatewayError("CONFIG_INVALID", "defaultTimeoutMs 必须在 1000..1800000 之间");
    if (k === "maxTimeoutMs" && (n < 1000 || n > 1800000)) throw new GatewayError("CONFIG_INVALID", "maxTimeoutMs 必须在 1000..1800000 之间");
    out[k] = n;
  }
  if (raw.dshPermitTtlMs !== undefined) {
    const n = raw.dshPermitTtlMs;
    if (!Number.isSafeInteger(n) || n < 1000 || n > 86400000) throw new GatewayError("CONFIG_INVALID", "dshPermitTtlMs 必须在 1000..86400000 之间");
    out.dshPermitTtlMs = n;
  }
  if (raw.notifyMainSteer !== undefined) {
    if (typeof raw.notifyMainSteer !== "boolean") throw new GatewayError("CONFIG_INVALID", "notifyMainSteer 必须是布尔值");
    out.notifyMainSteer = raw.notifyMainSteer;
  }
  if (raw.allowedExecutableExtensions !== undefined) {
    if (!Array.isArray(raw.allowedExecutableExtensions) || raw.allowedExecutableExtensions.some((x) => typeof x !== "string" || !/^\.[a-z0-9]{1,10}$/i.test(x))) throw new GatewayError("CONFIG_INVALID", "allowedExecutableExtensions 必须是扩展名数组");
    out.allowedExecutableExtensions = [...new Set(raw.allowedExecutableExtensions.map((x) => x.toLowerCase()))];
    if (!out.allowedExecutableExtensions.length) throw new GatewayError("CONFIG_INVALID", "allowedExecutableExtensions 不得为空");
  }
  if (out.defaultTimeoutMs > out.maxTimeoutMs) throw new GatewayError("CONFIG_INVALID", "defaultTimeoutMs 不得大于 maxTimeoutMs");
  for (const k of ["allowedExtraTools", "deniedExtraTools"]) {
    if (raw[k] === undefined) continue;
    if (!Array.isArray(raw[k]) || raw[k].some((x) => typeof x !== "string" || !/^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/.test(x))) throw new GatewayError("CONFIG_INVALID", `${k} 必须是合法工具名数组`);
    out[k] = [...new Set(raw[k])];
  }
  for (const n of out.allowedExtraTools) if (isDangerousToolName(n)) throw new GatewayError("CONFIG_INVALID", `allowedExtraTools 不得放行危险工具 ${n}`);
  if (out.deniedExtraTools.includes("external_tool")) throw new GatewayError("CONFIG_INVALID", "deniedExtraTools 不得禁用网关自身");
  const rawCaptain = raw.captainGuard;
  if (rawCaptain !== undefined && (rawCaptain === null || typeof rawCaptain !== "object" || Array.isArray(rawCaptain))) {
    throw new GatewayError("CONFIG_INVALID", "captainGuard 必须是对象");
  }
  const cg = rawCaptain ?? {};
  const captainKeys = new Set(["enabled", "logEnabled", "stateDir", "logPath", "allowTools"]);
  for (const key of Object.keys(cg)) {
    if (!captainKeys.has(key)) throw new GatewayError("CONFIG_INVALID", `未知配置项 captainGuard.${key}`);
  }
  for (const key of ["enabled", "logEnabled"]) {
    if (cg[key] !== undefined && typeof cg[key] !== "boolean") {
      throw new GatewayError("CONFIG_INVALID", `captainGuard.${key} 必须是布尔值`);
    }
  }
  let captainStateDir = CAPTAIN_GUARD_DEFAULT_STATE_DIR;
  if (cg.stateDir !== undefined) {
    if (typeof cg.stateDir !== "string" || !cg.stateDir.trim() || cg.stateDir.includes("\0")) {
      throw new GatewayError("CONFIG_INVALID", "captainGuard.stateDir 必须是非空本地路径");
    }
    captainStateDir = path.normalize(cg.stateDir);
    if (path.isAbsolute(captainStateDir) && (captainStateDir.startsWith("\\\\?\\") || captainStateDir.startsWith("\\\\.\\"))) {
      throw new GatewayError("CONFIG_INVALID", "captainGuard.stateDir 不允许设备路径");
    }
  }
  const captainLogPath = absolute(
    cg.logPath,
    "captainGuard.logPath",
    baseDir,
    path.join(out.stateDir, CAPTAIN_GUARD_DEFAULT_LOG_FILE),
  );
  let captainAllowTools = [];
  if (cg.allowTools !== undefined) {
    if (
      !Array.isArray(cg.allowTools)
      || cg.allowTools.some((x) => typeof x !== "string" || !/^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/.test(x))
    ) {
      throw new GatewayError("CONFIG_INVALID", "captainGuard.allowTools 必须是合法工具名数组");
    }
    captainAllowTools = [...new Set(cg.allowTools)];
  }
  out.captainGuard = Object.freeze({
    enabled: cg.enabled ?? true,
    logEnabled: cg.logEnabled ?? true,
    stateDir: captainStateDir,
    logPath: captainLogPath,
    allowTools: Object.freeze(captainAllowTools),
  });
  // The active rule table is loaded read-only from registryPath/tools.db and
  // is the sole source of black/gray/allow rules. The vendored seed is
  // migration input only, never a runtime fallback. Missing/corrupt DB,
  // tables, rows, or meta fail closed at config load.
  out.policyTable = loadPolicyTable(out.registryPath, {
    allowedExtraTools: out.allowedExtraTools, deniedExtraTools: out.deniedExtraTools,
  });
  return Object.freeze(out);
}
