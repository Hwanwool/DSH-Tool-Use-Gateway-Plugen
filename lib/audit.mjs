import fs from "node:fs";
import path from "node:path";
import { GatewayError } from "./errors.mjs";

const SCHEMA = "external-tool-gateway/audit-v1";
function localDate(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
export class Audit {
  constructor({ dir, now = () => new Date(), fsync = true }) {
    this.dir = dir; this.now = now; this.fsync = fsync;
    fs.mkdirSync(dir, { recursive: true });
    this.checkTail();
  }
  fileFor(d) { return path.join(this.dir, `audit-${localDate(d)}.jsonl`); }
  checkTail() {
    let files;
    try { files = fs.readdirSync(this.dir).filter((f) => /^audit-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort(); }
    catch (e) { throw new GatewayError("AUDIT_UNAVAILABLE", "无法读取审计目录", { cause: String(e.message || e) }); }
    for (const f of files) {
      const txt = fs.readFileSync(path.join(this.dir, f), "utf8");
      if (!txt) continue;
      if (!txt.endsWith("\n")) throw new GatewayError("AUDIT_CORRUPT", `审计文件尾行损坏：${f}`);
      const lines = txt.slice(0, -1).split("\n");
      try { for (const l of lines) JSON.parse(l); }
      catch { throw new GatewayError("AUDIT_CORRUPT", `审计文件包含损坏记录：${f}`); }
    }
  }
  append(event, fields = {}) {
    if (typeof event !== "string" || !event) throw new GatewayError("AUDIT_UNAVAILABLE", "审计事件名缺失");
    const d = this.now();
    const line = JSON.stringify({ schema: SCHEMA, ts: d.toISOString(), event, ...fields }) + "\n";
    let fd;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const file = this.fileFor(d);
      fd = fs.openSync(file, "a");
      fs.writeSync(fd, line, null, "utf8");
      if (this.fsync) fs.fsyncSync(fd);
    } catch (e) {
      throw new GatewayError("AUDIT_UNAVAILABLE", "审计写入失败；不允许在不可审计时继续执行或变更待确认状态", { cause: String(e.message || e) });
    } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
    return JSON.parse(line);
  }
  readAll() {
    return fs.readdirSync(this.dir).filter((f) => /^audit-.*\.jsonl$/.test(f)).sort().flatMap((f) =>
      fs.readFileSync(path.join(this.dir, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));
  }
}
