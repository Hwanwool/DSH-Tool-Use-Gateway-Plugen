import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { GatewayError } from "./errors.mjs";
import { placeholdersOf } from "./template.mjs";

const TOOL_COLS = new Set(["name", "path", "aliases", "purpose", "type"]);
const EX_COLS = new Set(["tool_name", "scene", "template"]);
const normalize = (s) => String(s ?? "").trim().toLowerCase();
export function aliasList(aliases) { return String(aliases ?? "").split(/[,，、]/).map((x) => x.trim().toLowerCase()).filter(Boolean); }
function validateExample(ex) {
  if (!ex || typeof ex.template !== "string") throw new GatewayError("EXAMPLE_TEMPLATE_INVALID", "范例缺少模板");
  placeholdersOf(ex.template);
  return ex;
}
export function inspectSchema(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
  if (!tables.includes("tools") || !tables.includes("examples")) return { ok: false, reason: "登记库缺少 tools/examples 表" };
  const tc = db.prepare("PRAGMA table_info(tools)").all().map((r) => r.name);
  const ec = db.prepare("PRAGMA table_info(examples)").all().map((r) => r.name);
  if (!tc.includes("name") || !tc.includes("path") || !tc.includes("type") || !ec.includes("tool_name") || !ec.includes("template") || !ec.includes("scene") || !ec.includes("id")) {
    return { ok: false, reason: "登记库表结构不兼容" };
  }
  if (!tables.includes("locations")) return { ok: false, reason: "登记库缺少 locations 表" };
  return { ok: true, tables };
}
export class Registry {
  constructor(dbPath) { this.dbPath = dbPath; }
  withDb(fn, { missingIsUnavailable = true } = {}) {
    let db;
    try { db = new DatabaseSync(this.dbPath, { readOnly: true }); }
    catch (e) {
      if (missingIsUnavailable) throw new GatewayError("REGISTRY_UNAVAILABLE", "exe-path 登记库不可用；不得自行注册或绕过", { cause: String(e.message || e) });
      throw e;
    }
    try {
      const schema = inspectSchema(db);
      if (!schema.ok) throw new GatewayError("REGISTRY_UNAVAILABLE", schema.reason);
      return fn(db);
    } finally { try { db.close(); } catch {} }
  }
  query({ kind = "all", name = undefined, keyword = undefined, limit = 50 } = {}) {
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 200)) throw new GatewayError("ARGUMENTS_INVALID", "limit 必须为 1..200 的整数");
    if (name !== undefined && (typeof name !== "string" || !name.trim() || name.length > 256)) throw new GatewayError("ARGUMENTS_INVALID", "name 必须是非空字符串");
    if (keyword !== undefined && (typeof keyword !== "string" || !keyword.trim() || keyword.length > 256)) throw new GatewayError("ARGUMENTS_INVALID", "keyword 必须是非空字符串");
    if (!["all", "tool", "examples", "locations", "drill"].includes(kind)) throw new GatewayError("ARGUMENTS_INVALID", "未知查询 kind");
    return this.withDb((db) => {
      const tools = db.prepare("SELECT name,path,aliases,purpose,type FROM tools ORDER BY name COLLATE NOCASE").all();
      const locations = db.prepare("SELECT name,path,aliases,purpose FROM locations ORDER BY name COLLATE NOCASE").all();
      const allExamples = db.prepare("SELECT id,tool_name,scene,template FROM examples ORDER BY id").all();
      const result = { kind, tools: [], examples: [], locations: [] };
      let selected = tools;
      if (kind === "tool" || kind === "examples" || kind === "drill") {
        const needle = normalize(name ?? keyword ?? "");
        if (!needle) throw new GatewayError("ARGUMENTS_MISSING", `${kind} 查询需要 name 或 keyword`);
        selected = kind === "tool" ? tools.filter((t) => normalize(t.name) === needle || normalize(t.aliases).split(/[,，、]/).map((x) => x.trim()).includes(needle))
          : tools.filter((t) => [t.name, t.aliases, t.purpose].some((v) => normalize(v).includes(needle)));
      }
      if (kind === "locations") return { ...result, locations: locations.filter((l) => { const n = normalize(name ?? keyword ?? ""); return !n || normalize(l.name).includes(n) || normalize(l.aliases).includes(n) || normalize(l.purpose).includes(n); }).slice(0, limit) };
      result.tools = selected.slice(0, limit).map((t) => ({ ...t, examples: allExamples.filter((x) => normalize(x.tool_name) === normalize(t.name)) }));
      result.examples = (kind === "all" ? allExamples.slice(0, limit) : result.tools.flatMap((t) => t.examples)).slice(0, limit);
      result.locations = kind === "all" ? locations.slice(0, limit) : [];
      return result;
    });
  }
  snapshot() {
    return this.withDb((db) => {
      const tools = db.prepare("SELECT name,path,aliases,purpose,type FROM tools ORDER BY name COLLATE NOCASE").all();
      const examples = db.prepare("SELECT id,tool_name,scene,template FROM examples ORDER BY id").all();
      const locations = db.prepare("SELECT name,path,aliases,purpose FROM locations ORDER BY name COLLATE NOCASE").all();
      return { tools, examples, locations };
    });
  }
}
export async function supplementRegistration({ dbPath, toolName, example = null, alias = null, backupDir, now = () => new Date() }) {
  const { DatabaseSync: Sqlite } = await import("node:sqlite");
  const fs = await import("node:fs");
  const path = await import("node:path");
  let db;
  try { db = new Sqlite(dbPath); } catch (e) { throw new GatewayError("REGISTRY_UNAVAILABLE", "登记库不可写或不可用", { cause: String(e.message || e) }); }
  let backup = null;
  try {
    if (inspectSchema(db).ok !== true) throw new GatewayError("REGISTRY_UNAVAILABLE", "登记库表结构不兼容");
    const row = db.prepare("SELECT name,aliases FROM tools WHERE name = ? COLLATE NOCASE").get(toolName);
    if (!row) throw new GatewayError("TOOL_NOT_FOUND", `未登记工具 ${toolName}`);
    if (example) {
      validateExample(example);
      if (typeof example.scene !== "string" || !example.scene.trim() || example.scene.length > 512) throw new GatewayError("ARGUMENTS_INVALID", "example.scene 必须是非空字符串");
      if (db.prepare("SELECT 1 FROM examples WHERE tool_name = ? COLLATE NOCASE AND scene = ?").get(row.name, example.scene)) throw new GatewayError("DUPLICATE_EXAMPLE_SCENE", "该工具下 scene 已存在");
    }
    fs.mkdirSync(backupDir, { recursive: true });
    const stamp = now().toISOString().replace(/[:.]/g, "-");
    backup = path.join(backupDir, `exe-path-${stamp}-${process.pid}.bak.sqlite`);
    db.exec(`VACUUM INTO '${backup.replaceAll("'", "''")}'`);
    db.exec("BEGIN IMMEDIATE");
    try {
      if (alias) {
        const current = aliasList(row.aliases), next = normalize(alias);
        if (!/^[^\s,，、]{1,128}$/.test(alias)) throw new GatewayError("ARGUMENTS_INVALID", "alias 必须是单个合法别名");
        if (!current.includes(next)) {
          const merged = [...current, next].join(", ");
          db.prepare("UPDATE tools SET aliases = ? WHERE name = ?").run(merged, row.name);
        }
      }
      if (example) db.prepare("INSERT INTO examples(tool_name,scene,template) VALUES(?,?,?)").run(row.name, example.scene.trim(), example.template);
      db.exec("COMMIT");
    } catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; }
    return { tool: row.name, alias, example, backup };
  } catch (e) {
    if (e instanceof GatewayError) throw e;
    throw new GatewayError("REGISTRY_WRITE_FAILED", "登记补充写入失败", { cause: String(e.message || e) });
  } finally { try { db.close(); } catch {} }
}

const REG_KEYS = new Set(["mode", "name", "path", "type", "purpose", "aliases", "examples"]);
function invalid(msg) { throw new GatewayError("SUPPLEMENT_INVALID", msg); }
function parseAliases(v) {
  const list = typeof v === "string" ? v.split(/[,，、]/).map((s) => s.trim()).filter(Boolean) : v;
  if (!Array.isArray(list) || list.length > 32 || list.some((s) => typeof s !== "string" || !s.trim() || s.length > 128 || /[,，、]/.test(s))) invalid("aliases 必须是 1..32 个不含分隔符的字符串");
  return [...new Set(list.map((s) => s.trim()))];
}
export function validateRegistration(reg, { dbPath, allowedExtensions = [".exe", ".com"], now = () => new Date(), requestId = "supplement" } = {}) {
  if (!reg || typeof reg !== "object" || Array.isArray(reg)) invalid("supplement.registration 必须是对象");
  for (const k of Object.keys(reg)) if (!REG_KEYS.has(k)) invalid(`登记补充含未知字段 ${k}`);
  if (!["create", "amend"].includes(reg.mode)) invalid("mode 必须是 create 或 amend");
  if (typeof reg.name !== "string" || !/^[^\s/,，、]{1,128}$/.test(reg.name)) invalid("name 必须是 1..128 个不含路径分隔符的名称");
  let db;
  try { db = new DatabaseSync(dbPath); } catch (e) { throw new GatewayError("STORAGE_UNAVAILABLE", "登记库不可写或不可用", { cause: String(e.message || e) }); }
  try {
    if (!inspectSchema(db).ok) invalid("登记库表结构不支持补充写入");
    const existing = db.prepare("SELECT name,path,aliases,purpose,type FROM tools WHERE name = ? COLLATE NOCASE").get(reg.name);
    if (reg.mode === "create" && existing) invalid("create 的 name 已存在");
    if (reg.mode === "amend" && !existing) invalid("amend 的 name 不存在");
    if (reg.mode === "create") for (const k of ["path", "type", "purpose", "aliases"]) if (reg[k] === undefined) invalid(`create 缺少 ${k}`);
    if (reg.mode === "amend" && !["path", "type", "purpose", "aliases", "examples"].some((k) => reg[k] !== undefined)) invalid("amend 至少补充一个字段");
    if (reg.type !== undefined && !["cli", "gui"].includes(reg.type)) invalid("type 必须是明确的 cli 或 gui");
    if (reg.purpose !== undefined && (typeof reg.purpose !== "string" || !reg.purpose.trim() || reg.purpose.length > 1000)) invalid("purpose 必须是 1..1000 字符字符串");
    const aliases = reg.aliases === undefined ? undefined : parseAliases(reg.aliases);
    let normalizedPath;
    if (reg.path !== undefined) {
      if (typeof reg.path !== "string" || !path.isAbsolute(reg.path) || reg.path.includes("\0") || reg.path.startsWith("\\\\?\\") || reg.path.startsWith("\\\\.\\")) invalid("path 必须是规范化绝对本地路径");
      let st, real;
      try { st = fs.statSync(reg.path); real = fs.realpathSync.native(reg.path); } catch { invalid("path 必须指向现存常规文件"); }
      if (!st.isFile()) invalid("path 必须指向常规文件，不能是目录");
      if (!allowedExtensions.includes(path.extname(real).toLowerCase())) invalid("path 扩展名不在允许的可执行扩展名集合");
      normalizedPath = path.normalize(reg.path);
    }
    if (reg.examples !== undefined) {
      if (!Array.isArray(reg.examples) || reg.examples.length > 64) invalid("examples 必须是最多 64 项的数组");
      for (const ex of reg.examples) {
        if (!ex || typeof ex !== "object" || Array.isArray(ex) || Object.keys(ex).some((k) => !["scene", "template"].includes(k)) || Object.keys(ex).length !== 2) invalid("example 必须且只能有 scene/template");
        if (typeof ex.scene !== "string" || !ex.scene.trim() || ex.scene.length > 256) invalid("scene 必须是 1..256 字符字符串");
        if (typeof ex.template !== "string") invalid("template 必须是字符串");
        try { placeholdersOf(ex.template); } catch { invalid("template 不符合受限模板文法"); }
        if (db.prepare("SELECT 1 FROM examples WHERE tool_name = ? COLLATE NOCASE AND scene = ?").get(existing?.name ?? reg.name, ex.scene)) invalid("同工具同 scene 已存在，v1 不允许覆盖");
      }
    }
    return { mode: reg.mode, name: existing?.name ?? reg.name, path: normalizedPath ?? existing?.path, type: reg.type ?? existing?.type, purpose: reg.purpose?.trim() ?? existing?.purpose, aliases, examples: reg.examples ?? [] };
  } finally { try { db.close(); } catch {} }
}
export function applyRegistration({ reg, dbPath, backupDir, allowedExtensions, now = () => new Date(), requestId }) {
  const v = validateRegistration(reg, { dbPath, allowedExtensions, now, requestId });
  const db = new DatabaseSync(dbPath);
  try {
    const before = db.prepare("SELECT name,path,aliases,purpose,type FROM tools ORDER BY name").all();
    const examplesBefore = db.prepare("SELECT id,tool_name,scene,template FROM examples ORDER BY id").all();
    fs.mkdirSync(backupDir, { recursive: true });
    const utc = now().toISOString().replace(/[-:.]/g, "");
    const backup = path.join(backupDir, `tools-${utc}-${requestId}.db`);
    db.exec(`VACUUM INTO '${backup.replaceAll("'", "''")}'`);
    db.exec("BEGIN IMMEDIATE");
    try {
      if (v.mode === "create") {
        db.prepare("INSERT INTO tools(name,path,aliases,purpose,type) VALUES(?,?,?,?,?)").run(v.name, v.path, v.aliases.join(", "), v.purpose, v.type);
      } else {
        const old = db.prepare("SELECT name,path,aliases,purpose,type FROM tools WHERE name = ? COLLATE NOCASE").get(v.name);
        const merged = v.aliases === undefined ? old.aliases : [...new Set([...aliasList(old.aliases), ...v.aliases.map((x) => x.toLowerCase())])].join(", ");
        db.prepare("UPDATE tools SET path=?, aliases=?, purpose=?, type=? WHERE name=?").run(v.path, merged, v.purpose, v.type, old.name);
      }
      for (const ex of v.examples) db.prepare("INSERT INTO examples(tool_name,scene,template) VALUES(?,?,?)").run(v.name, ex.scene, ex.template);
      db.exec("COMMIT");
    } catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; }
    const after = db.prepare("SELECT name,path,aliases,purpose,type FROM tools ORDER BY name").all();
    const examplesAfter = db.prepare("SELECT id,tool_name,scene,template FROM examples ORDER BY id").all();
    const hash = (x) => crypto.createHash("sha256").update(JSON.stringify(x)).digest("hex");
    return { backup, beforeHash: hash([before, examplesBefore]), afterHash: hash([after, examplesAfter]), beforeCount: before.length, afterCount: after.length };
  } catch (e) {
    if (e instanceof GatewayError) throw e;
    throw new GatewayError("STORAGE_UNAVAILABLE", "登记补充写入失败，事务已回滚", { cause: String(e.message || e) });
  } finally { try { db.close(); } catch {} }
}
