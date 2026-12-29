import { spawn } from "node:child_process";
import { GatewayError } from "./errors.mjs";

const ENV_KEYS = ["PATH", "Path", "PATHEXT", "SystemRoot", "SYSTEMROOT", "windir", "WINDIR", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "COMSPEC", "ComSpec", "LANG", "LC_ALL"];
export function safeEnv(extra = {}) {
  const env = {};
  for (const k of ENV_KEYS) if (process.env[k] !== undefined) env[k] = process.env[k];
  for (const [k, v] of Object.entries(extra)) if (typeof v === "string" && !k.includes("\0") && !v.includes("\0") && !["NODE_OPTIONS", "NODE_PATH", "COMSPEC"].includes(k.toUpperCase())) env[k] = v;
  return env;
}
function killTree(pid) {
  if (!pid) return;
  if (process.platform === "win32") {
    try { const k = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { shell: false, windowsHide: true, stdio: "ignore" }); k.on("error", () => {}); } catch {}
  } else { try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch {} } }
}
export function runArgv({ file, args = [], cwd, env = {}, timeoutMs = 30000, maxOutputBytes = 65536, killGraceMs = 1500 }) {
  return new Promise((resolve, reject) => {
    if (typeof file !== "string" || !file || file.includes("\0") || args.some((a) => typeof a !== "string" || a.includes("\0"))) {
      reject(new GatewayError("SPAWN_FAILED", "非法执行文件或参数"));
      return;
    }
    const started = Date.now();
    let stdout = "", stderr = "", outBytes = 0, errBytes = 0, outCut = false, errCut = false;
    let settled = false, timedOut = false, timer;
    let child;
    try {
      child = spawn(file, args, { shell: false, windowsHide: true, cwd, env: safeEnv(env), stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
    } catch (e) { reject(new GatewayError("SPAWN_FAILED", "无法启动程序", { cause: String(e.message || e) })); return; }
    const collect = (chunk, which) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      if (which === "out") {
        if (outBytes >= maxOutputBytes) { outCut = true; return; }
        const take = buf.subarray(0, maxOutputBytes - outBytes); outBytes += take.length; if (take.length < buf.length) outCut = true; stdout += take.toString("utf8");
      } else {
        if (errBytes >= maxOutputBytes) { errCut = true; return; }
        const take = buf.subarray(0, maxOutputBytes - errBytes); errBytes += take.length; if (take.length < buf.length) errCut = true; stderr += take.toString("utf8");
      }
    };
    child.stdout?.on("data", (c) => collect(c, "out"));
    child.stderr?.on("data", (c) => collect(c, "err"));
    const finish = (code, signal, spawnError = undefined) => {
      if (settled) return; settled = true; clearTimeout(timer);
      resolve({ exitCode: code, signal: signal ?? null, stdout, stderr, stdoutTruncated: outCut, stderrTruncated: errCut,
        durationMs: Date.now() - started, timedOut, spawnError: spawnError ? String(spawnError.message || spawnError) : null });
    };
    child.on("error", (e) => finish(null, null, e));
    child.on("close", (code, signal) => finish(code, signal));
    if (timeoutMs > 0) timer = setTimeout(() => { timedOut = true; killTree(child.pid); setTimeout(() => finish(null, "SIGTERM"), Math.max(100, killGraceMs)).unref?.(); }, timeoutMs);
  });
}
export function runGui({ file, args = [], cwd }) {
  return new Promise((resolve, reject) => {
    if (typeof file !== "string" || !file || file.includes("\0") || !Array.isArray(args) || args.some((a) => typeof a !== "string" || a.includes("\0"))) {
      reject(new GatewayError("SPAWN_FAILED", "非法 GUI 执行文件或参数"));
      return;
    }
    let child;
    try {
      child = spawn(file, args, { shell: false, detached: true, windowsHide: false, cwd, env: safeEnv(), stdio: "ignore" });
    } catch (e) { reject(new GatewayError("SPAWN_FAILED", "无法启动 GUI 程序", { cause: String(e.message || e) })); return; }
    let settled = false;
    const done = (fn, v) => { if (settled) return; settled = true; fn(v); };
    child.once("spawn", () => { child.unref(); done(resolve, { pid: child.pid ?? null }); });
    child.once("error", (e) => done(reject, new GatewayError("SPAWN_FAILED", "无法启动 GUI 程序", { cause: String(e.message || e) })));
  });
}
export const runner = { runArgv, runGui };
