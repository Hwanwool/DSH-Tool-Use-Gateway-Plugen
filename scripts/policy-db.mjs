#!/usr/bin/env node
/**
 * Explicit administrator CLI for the independent policy tables in tools.db.
 * The runtime plugin never calls mutation commands; this script is not invoked
 * at startup and does not auto-create/migrate a DB on read paths.
 *
 * Usage (always pass the real registry DB explicitly):
 *   node scripts/policy-db.mjs migrate --db <tools.db> [--backup-dir <dir>]
 *   node scripts/policy-db.mjs list --db <tools.db>
 *   node scripts/policy-db.mjs add --db <tools.db> --file <rule.json>
 *   node scripts/policy-db.mjs update <id> --db <tools.db> --file <patch.json>
 *   node scripts/policy-db.mjs remove <id> --db <tools.db>
 *   node scripts/policy-db.mjs import --db <tools.db> --file <rules.json>
 *
 * Captain Tool Guard allow-list (independent table in the same tools.db):
 *   node scripts/policy-db.mjs captain-migrate --db <tools.db> [--backup-dir <dir>]
 *   node scripts/policy-db.mjs captain-list --db <tools.db>
 *   node scripts/policy-db.mjs captain-add --db <tools.db> --file <entry.json>
 *   node scripts/policy-db.mjs captain-remove <tool> --db <tools.db>
 *   node scripts/policy-db.mjs captain-import --db <tools.db> --file <tools.json>
 *
 * Captain entry JSON: { tool, ordinal?: integer, description?: string,
 *                       metadata?: object }. captain-import accepts a string
 * array, entry array or { tools: [...] } and replaces the full allow table;
 * an empty list clears it. The runtime never runs these mutation commands.
 *
 * Rule JSON: { id, level: "black"|"gray"|"allow", target: { ... }, reason,
 *              ordinal?: integer, code?: string|null }
 * import accepts a rule array or { rules: [...] } and replaces the full table.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  migratePolicyDb, listPolicyRules, mutatePolicyDb, POLICY_DB_SCHEMA_VERSION,
} from "../lib/policy-db.mjs";
import { POLICY_SCHEMA } from "../lib/policy-rules.mjs";
import { GatewayError } from "../lib/errors.mjs";
import {
  CAPTAIN_GUARD_ALLOW_SCHEMA,
  isCaptainAllowToolName,
  migrateCaptainAllowDb,
  listCaptainAllowTools,
  mutateCaptainAllowDb,
} from "../lib/captain-allow-db.mjs";

const HELP = fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("*/")[0].replace(/^#!.*\n\/\*\*?/, "").replace(/^ \* ?/gm, "").trim();

function parseArgs(argv) {
  const out = { positional: [], db: null, file: null, backupDir: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") { out.help = true; continue; }
    if (["--db", "--file", "--backup-dir"].includes(a)) {
      const v = argv[++i];
      if (!v || v.startsWith("--")) throw new GatewayError("INVALID_ARGS", `${a} 缺少值`);
      if (a === "--db") out.db = v; else if (a === "--file") out.file = v; else out.backupDir = v;
    } else if (a.startsWith("--")) throw new GatewayError("INVALID_ARGS", `未知选项：${a}`);
    else out.positional.push(a);
  }
  return out;
}
function requireDb(opts) {
  if (!opts.db) throw new GatewayError("INVALID_ARGS", "必须用 --db 显式指定 tools.db 位置（不会自动猜测/创建数据库）");
  if (!path.isAbsolute(opts.db)) throw new GatewayError("INVALID_ARGS", "--db 必须是绝对路径");
}
function readJson(file) {
  if (!file) throw new GatewayError("INVALID_ARGS", "缺少 --file <JSON 文件>");
  let raw;
  try { raw = fs.readFileSync(file, "utf8"); } catch (e) { throw new GatewayError("INVALID_ARGS", `无法读取 ${file}: ${e.message}`); }
  try { return JSON.parse(raw); } catch (e) { throw new GatewayError("CONFIG_INVALID", `JSON 解析失败：${e.message}`); }
}
function ruleFields(obj, fallback = {}) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new GatewayError("CONFIG_INVALID", "规则必须是 JSON 对象");
  const merged = { ...fallback, ...obj };
  const id = merged.id, level = merged.level, target = merged.target, reason = merged.reason;
  if (typeof id !== "string" || !id.trim()) throw new GatewayError("CONFIG_INVALID", "规则 id 必须是非空字符串");
  if (!["black", "gray", "allow"].includes(level)) throw new GatewayError("CONFIG_INVALID", `规则 ${id} level 必须是 black|gray|allow`);
  if (!target || typeof target !== "object" || Array.isArray(target)) throw new GatewayError("CONFIG_INVALID", `规则 ${id} target 必须是对象`);
  if (typeof reason !== "string" || !reason.trim()) throw new GatewayError("CONFIG_INVALID", `规则 ${id} reason 必须是非空字符串`);
  const code = merged.code === undefined || merged.code === null ? null : merged.code;
  if (code !== null && typeof code !== "string") throw new GatewayError("CONFIG_INVALID", `规则 ${id} code 必须是字符串或 null`);
  let ordinal = merged.ordinal;
  if (ordinal !== undefined && (!Number.isSafeInteger(ordinal))) throw new GatewayError("CONFIG_INVALID", `规则 ${id} ordinal 必须是安全整数`);
  return { id, level, target, reason, code, ...(ordinal === undefined ? {} : { ordinal }) };
}
function insertRule(db, r, ordinal) {
  db.prepare("INSERT INTO policy_rules(id,level,target_json,ordinal,reason,code) VALUES(?,?,?,?,?,?)")
    .run(r.id, r.level, JSON.stringify(r.target), ordinal, r.reason, r.code);
}
function captainEntry(raw, index = 0) {
  const obj = typeof raw === "string" ? { tool: raw } : raw;
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new GatewayError("CONFIG_INVALID", `允许清单第 ${index + 1} 项必须是工具名或对象`);
  }
  if (!isCaptainAllowToolName(obj.tool)) {
    throw new GatewayError("CONFIG_INVALID", `允许清单第 ${index + 1} 项的 tool 非法`);
  }
  const description = obj.description === undefined ? "" : obj.description;
  if (typeof description !== "string") throw new GatewayError("CONFIG_INVALID", `允许清单 ${obj.tool} 的 description 必须是字符串`);
  const metadata = obj.metadata === undefined ? {} : obj.metadata;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    throw new GatewayError("CONFIG_INVALID", `允许清单 ${obj.tool} 的 metadata 必须是对象`);
  }
  if (obj.ordinal !== undefined && (!Number.isSafeInteger(obj.ordinal) || obj.ordinal < 0)) {
    throw new GatewayError("CONFIG_INVALID", `允许清单 ${obj.tool} 的 ordinal 必须是非负安全整数`);
  }
  return {
    tool: obj.tool,
    description,
    metadata,
    ...(obj.ordinal === undefined ? {} : { ordinal: obj.ordinal }),
  };
}
function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help || !opts.positional.length) { process.stdout.write(HELP + "\n"); return; }
  requireDb(opts);
  const cmd = opts.positional[0], db = path.resolve(opts.db);
  let result;
  if (cmd === "migrate") {
    result = migratePolicyDb(db, { backupDir: opts.backupDir ? path.resolve(opts.backupDir) : undefined });
  } else if (cmd === "list") {
    result = { db, ...listPolicyRules(db) };
  } else if (cmd === "add") {
    const raw = readJson(opts.file);
    if (Array.isArray(raw)) throw new GatewayError("INVALID_ARGS", "add 只接收单条规则；多条请用 import（整表替换）");
    const r = ruleFields(raw);
    result = mutatePolicyDb(db, (dbh) => {
      const ordinal = r.ordinal ?? dbh.prepare("SELECT COALESCE(MAX(ordinal),0)+10 AS next FROM policy_rules").get().next;
      insertRule(dbh, r, ordinal);
      return { action: "add", id: r.id, ordinal };
    }, { backup: true });
  } else if (cmd === "update") {
    const id = opts.positional[1];
    if (!id) throw new GatewayError("INVALID_ARGS", "update 需要位置参数 <id>");
    const patch = readJson(opts.file);
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new GatewayError("CONFIG_INVALID", "update patch 必须是对象");
    if (patch.id !== undefined && patch.id !== id) throw new GatewayError("CONFIG_INVALID", "update 不能修改规则 id");
    result = mutatePolicyDb(db, (dbh) => {
      const cur = dbh.prepare("SELECT id,level,target_json,ordinal,reason,code FROM policy_rules WHERE id=?").get(id);
      if (!cur) throw new GatewayError("REQUEST_NOT_FOUND", `策略规则不存在：${id}`);
      let target = JSON.parse(cur.target_json);
      if (patch.target && typeof patch.target === "object" && !Array.isArray(patch.target)) target = { ...target, ...patch.target };
      const merged = { id, level: patch.level ?? cur.level, target: patch.target ? target : JSON.parse(cur.target_json), reason: patch.reason ?? cur.reason, code: patch.code === undefined ? cur.code : patch.code, ordinal: patch.ordinal ?? cur.ordinal };
      const r = ruleFields(merged);
      dbh.prepare("UPDATE policy_rules SET level=?,target_json=?,ordinal=?,reason=?,code=? WHERE id=?")
        .run(r.level, JSON.stringify(r.target), r.ordinal, r.reason, r.code, id);
      return { action: "update", id, ordinal: r.ordinal };
    }, { backup: true });
  } else if (cmd === "remove") {
    const id = opts.positional[1];
    if (!id) throw new GatewayError("INVALID_ARGS", "remove 需要位置参数 <id>");
    result = mutatePolicyDb(db, (dbh) => {
      const info = dbh.prepare("DELETE FROM policy_rules WHERE id=?").run(id);
      if (!info.changes) throw new GatewayError("REQUEST_NOT_FOUND", `策略规则不存在：${id}`);
      return { action: "remove", id };
    }, { backup: true });
  } else if (cmd === "import") {
    const raw = readJson(opts.file);
    const list = Array.isArray(raw) ? raw : raw && Array.isArray(raw.rules) ? raw.rules : null;
    if (!list) throw new GatewayError("INVALID_ARGS", "import 文件必须是规则数组或 { rules: [...] }");
    result = mutatePolicyDb(db, (dbh) => {
      const oldCount = dbh.prepare("SELECT COUNT(*) AS n FROM policy_rules").get().n;
      dbh.exec("DELETE FROM policy_rules");
      list.forEach((rawRule, i) => {
        const r = ruleFields(rawRule);
        insertRule(dbh, r, r.ordinal ?? (i + 1) * 10);
      });
      return { action: "import", beforeCount: oldCount, afterCount: list.length };
    }, { backup: true });
  } else if (cmd === "captain-migrate") {
    result = migrateCaptainAllowDb(db, { backupDir: opts.backupDir ? path.resolve(opts.backupDir) : undefined });
  } else if (cmd === "captain-list") {
    result = { db, ...listCaptainAllowTools(db) };
  } else if (cmd === "captain-add") {
    const raw = readJson(opts.file);
    if (Array.isArray(raw)) throw new GatewayError("INVALID_ARGS", "captain-add 只接收单个条目；多条请用 captain-import（整表替换）");
    const entry = captainEntry(raw);
    result = mutateCaptainAllowDb(db, (dbh) => {
      const ordinal = entry.ordinal ?? dbh.prepare(
        "SELECT COALESCE(MAX(ordinal),0)+10 AS next FROM captain_guard_allow_tools",
      ).get().next;
      dbh.prepare(
        "INSERT INTO captain_guard_allow_tools(tool,ordinal,description,metadata_json) VALUES(?,?,?,?)",
      ).run(entry.tool, ordinal, entry.description, JSON.stringify(entry.metadata));
      return { action: "add", tool: entry.tool, ordinal };
    }, { backup: true, backupDir: opts.backupDir ? path.resolve(opts.backupDir) : undefined });
  } else if (cmd === "captain-remove") {
    const tool = opts.positional[1];
    if (!tool) throw new GatewayError("INVALID_ARGS", "captain-remove 需要位置参数 <tool>");
    if (!isCaptainAllowToolName(tool)) throw new GatewayError("INVALID_ARGS", `非法工具名：${tool}`);
    result = mutateCaptainAllowDb(db, (dbh) => {
      const info = dbh.prepare("DELETE FROM captain_guard_allow_tools WHERE tool=?").run(tool);
      if (!info.changes) throw new GatewayError("REQUEST_NOT_FOUND", `允许清单中不存在：${tool}`);
      return { action: "remove", tool };
    }, { backup: true, backupDir: opts.backupDir ? path.resolve(opts.backupDir) : undefined });
  } else if (cmd === "captain-import") {
    const raw = readJson(opts.file);
    const list = Array.isArray(raw) ? raw : raw && Array.isArray(raw.tools) ? raw.tools : null;
    if (!list) throw new GatewayError("INVALID_ARGS", "captain-import 文件必须是工具名/条目数组或 { tools: [...] }");
    const entries = list.map((rawEntry, index) => captainEntry(rawEntry, index));
    result = mutateCaptainAllowDb(db, (dbh) => {
      const oldCount = dbh.prepare("SELECT COUNT(*) AS n FROM captain_guard_allow_tools").get().n;
      dbh.exec("DELETE FROM captain_guard_allow_tools");
      const insert = dbh.prepare(
        "INSERT INTO captain_guard_allow_tools(tool,ordinal,description,metadata_json) VALUES(?,?,?,?)",
      );
      entries.forEach((entry, index) => {
        insert.run(entry.tool, entry.ordinal ?? (index + 1) * 10, entry.description, JSON.stringify(entry.metadata));
      });
      return { action: "import", beforeCount: oldCount, afterCount: entries.length };
    }, { backup: true, backupDir: opts.backupDir ? path.resolve(opts.backupDir) : undefined });
  } else throw new GatewayError("INVALID_ARGS", `未知子命令：${cmd}`);
  const header = cmd.startsWith("captain-")
    ? { schema: CAPTAIN_GUARD_ALLOW_SCHEMA }
    : { schema: POLICY_SCHEMA, dbSchemaVersion: POLICY_DB_SCHEMA_VERSION };
  process.stdout.write(JSON.stringify({ ...header, ...result }, null, 2) + "\n");
}

try { main(process.argv.slice(2)); }
catch (e) {
  const code = e?.code ?? "POLICY_DB_ERROR";
  process.stderr.write(JSON.stringify({ ok: false, code, message: String(e?.message || e) }, null, 2) + "\n");
  process.exitCode = code === "INVALID_ARGS" ? 2 : 1;
}
