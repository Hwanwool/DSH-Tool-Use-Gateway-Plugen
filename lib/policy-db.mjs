import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { GatewayError } from "./errors.mjs";
import { DEFAULT_POLICY_TABLE, POLICY_SCHEMA, compilePolicyTable, POLICY_LEVELS } from "./policy-rules.mjs";

export const POLICY_DB_SCHEMA_VERSION = "1";
export const POLICY_META_TABLE = "policy_meta";
export const POLICY_RULES_TABLE = "policy_rules";
export const POLICY_TABLE_DDL = Object.freeze([
  `CREATE TABLE IF NOT EXISTS policy_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS policy_rules (
    id TEXT PRIMARY KEY,
    level TEXT NOT NULL CHECK (level IN ('black','gray','allow')),
    target_json TEXT NOT NULL,
    ordinal INTEGER NOT NULL UNIQUE,
    reason TEXT NOT NULL,
    code TEXT
  )`,
]);

function fail(message) { throw new GatewayError("CONFIG_INVALID", `策略数据库非法（fail-closed）：${message}`); }
function isPlainObject(v) { return !!v && typeof v === "object" && !Array.isArray(v); }

/** Immutable v1.4 seed snapshot. Only migrate/import may read this; runtime never does. */
export function policySeedRows() {
  return DEFAULT_POLICY_TABLE.rules.map((rule, index) => ({
    id: rule.id, level: rule.level, target: JSON.parse(JSON.stringify(rule.target)),
    ordinal: (index + 1) * 10, reason: rule.reason, code: rule.code ?? null,
  }));
}

function tableNames(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
}
function requirePolicySchema(db) {
  const tables = tableNames(db);
  for (const t of [POLICY_META_TABLE, POLICY_RULES_TABLE]) {
    if (!tables.includes(t)) fail(`缺少 ${t} 表；请先由管理员运行 scripts/policy-db.mjs migrate`);
  }
  const metaCols = db.prepare(`PRAGMA table_info(${POLICY_META_TABLE})`).all().map((r) => r.name);
  const ruleCols = db.prepare(`PRAGMA table_info(${POLICY_RULES_TABLE})`).all().map((r) => r.name);
  if (!metaCols.includes("key") || !metaCols.includes("value")) fail("policy_meta 表结构不兼容");
  for (const col of ["id", "level", "target_json", "ordinal", "reason", "code"]) {
    if (!ruleCols.includes(col)) fail(`policy_rules 表结构不兼容：缺少 ${col}`);
  }
  const versions = db.prepare("SELECT value FROM policy_meta WHERE key = 'schema_version'").all();
  if (versions.length !== 1 || versions[0].value !== POLICY_DB_SCHEMA_VERSION) {
    fail(`policy_meta.schema_version 缺失、重复或不是 ${POLICY_DB_SCHEMA_VERSION}`);
  }
  return tables;
}

function rowsFromDb(db) {
  let raw;
  try { raw = db.prepare("SELECT id,level,target_json,ordinal,reason,code FROM policy_rules ORDER BY ordinal,id").all(); }
  catch (e) { fail(`无法读取 policy_rules：${String(e?.message || e)}`); }
  const ordinals = new Set();
  return raw.map((row, i) => {
    if (typeof row.id !== "string" || !row.id) fail(`policy_rules[${i}].id 非法`);
    if (!POLICY_LEVELS.includes(row.level)) fail(`规则 ${row.id} 的 level 非法`);
    if (!Number.isSafeInteger(row.ordinal)) fail(`规则 ${row.id} 的 ordinal 不是安全整数`);
    if (ordinals.has(row.ordinal)) fail(`规则 ordinal 重复：${row.ordinal}`);
    ordinals.add(row.ordinal);
    if (typeof row.reason !== "string" || !row.reason.trim()) fail(`规则 ${row.id} 缺少 reason`);
    if (row.code !== null && typeof row.code !== "string") fail(`规则 ${row.id} 的 code 类型非法`);
    let target;
    try { target = JSON.parse(row.target_json); } catch { fail(`规则 ${row.id} 的 target_json 不是有效 JSON`); }
    if (!isPlainObject(target)) fail(`规则 ${row.id} 的 target 不是对象`);
    return { id: row.id, level: row.level, target, ordinal: row.ordinal, reason: row.reason, ...(row.code === null ? {} : { code: row.code }) };
  });
}

function compileDbRows(rows, options = {}) {
  // `ordinal` is a storage-only column used to preserve row order in the DB.
  // It is deliberately NOT part of the public rule schema accepted by
  // compileRule (id/level/target/reason/code). Project each stored row to the
  // public rule shape before compiling; the already-sorted row order remains
  // the evaluation order (black > gray > allow is applied by evaluatePolicy).
  // Do not spread the row here: spreading storage metadata was the v1.4
  // blocker that made every migrated database fail with "未知字段 ordinal".
  const baseRules = rows.map((row) => ({
    id: row.id,
    level: row.level,
    target: row.target,
    reason: row.reason,
    ...(row.code === undefined ? {} : { code: row.code }),
  }));
  return compilePolicyTable({
    baseRules,
    allowedExtraTools: options.allowedExtraTools ?? [],
    deniedExtraTools: options.deniedExtraTools ?? [],
  });
}

function openReadOnly(dbPath) {
  if (typeof dbPath !== "string" || !path.isAbsolute(dbPath)) fail("policy DB 路径必须是绝对路径");
  if (!fs.existsSync(dbPath)) fail("数据库文件不存在；请先由管理员迁移，网关不会自动创建/改写 tools.db");
  try { return new DatabaseSync(dbPath, { readOnly: true }); }
  catch (e) { fail(`无法只读打开数据库：${String(e?.message || e)}`); }
}

/**
 * Read-only runtime loader. Never creates a DB/table, never seeds, and never
 * falls back to code constants. Any unavailable/invalid policy is fail-closed.
 */
export function loadPolicyTable(dbPath, options = {}) {
  let db;
  try {
    db = openReadOnly(dbPath);
    requirePolicySchema(db);
    const rows = rowsFromDb(db);
    const table = compileDbRows(rows, options);
    return Object.freeze({ ...table, source: "sqlite", sourcePath: dbPath, ruleCount: rows.length });
  } catch (e) {
    if (e instanceof GatewayError) {
      if (e.code === "CONFIG_INVALID") throw e;
      throw new GatewayError("CONFIG_INVALID", `策略数据库非法（fail-closed）：${e.message}`, { cause: e.cause });
    }
    throw new GatewayError("CONFIG_INVALID", `策略数据库非法（fail-closed）：${String(e?.message || e)}`);
  } finally { if (db) try { db.close(); } catch {} }
}

/** Read-only raw rows for maintenance listing. */
export function listPolicyRules(dbPath) {
  let db;
  try {
    db = openReadOnly(dbPath);
    requirePolicySchema(db);
    const rows = rowsFromDb(db).sort((a, b) => a.ordinal - b.ordinal || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    compileDbRows(rows);
    return { schema: POLICY_SCHEMA, dbSchemaVersion: POLICY_DB_SCHEMA_VERSION, rules: rows };
  } catch (e) {
    if (e instanceof GatewayError) throw e;
    throw new GatewayError("CONFIG_INVALID", `策略数据库非法（fail-closed）：${String(e?.message || e)}`);
  } finally { if (db) try { db.close(); } catch {} }
}

/**
 * Transactional admin mutation. fn(db) performs SQL; afterwards the entire
 * table is re-validated in the same transaction and committed only if valid.
 */
export function mutatePolicyDb(dbPath, fn, { backup = false, now = () => new Date() } = {}) {
  if (!fs.existsSync(dbPath)) fail("数据库文件不存在");
  let db;
  try { db = new DatabaseSync(dbPath); }
  catch (e) { fail(`无法打开数据库：${String(e?.message || e)}`); }
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    requirePolicySchema(db);
    let backupPath = null;
    if (backup) {
      const stamp = now().toISOString().replace(/[:.]/g, "-");
      backupPath = `${dbPath}.policy-backup-${stamp}-${process.pid}.sqlite`;
      db.exec(`VACUUM INTO '${backupPath.replaceAll("'", "''")}'`);
    }
    db.exec("BEGIN IMMEDIATE");
    let result;
    try {
      result = fn(db);
      compileDbRows(rowsFromDb(db));
      db.exec("COMMIT");
    } catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; }
    return { ...result, backup: backupPath };
  } catch (e) {
    if (e instanceof GatewayError) throw e;
    fail(String(e?.message || e));
  } finally { try { db.close(); } catch {} }
}

/**
 * First-write idempotent migration: consistent VACUUM INTO backup, then create
 * the independent policy tables and insert the v1.4 seed snapshot in one
 * transaction. Existing valid tables are a validated no-op (even if admin
 * modified rules); half-created/corrupt tables fail without writes.
 */
export function migratePolicyDb(dbPath, { backupDir = undefined, now = () => new Date() } = {}) {
  if (typeof dbPath !== "string" || !fs.existsSync(dbPath)) fail("数据库文件不存在；不会自动创建 tools.db");
  let db;
  try { db = new DatabaseSync(dbPath); }
  catch (e) { fail(`无法打开数据库：${String(e?.message || e)}`); }
  let backupPath = null;
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    // The database must already be a usable exe-path registry. New policy
    // tables are independent and do not touch tools/examples/locations.
    for (const t of ["tools", "examples", "locations"]) {
      if (!tableNames(db).includes(t)) fail(`不是有效 exe-path 登记库：缺少 ${t}`);
    }
    const tables = tableNames(db);
    const hasMeta = tables.includes(POLICY_META_TABLE);
    const hasRules = tables.includes(POLICY_RULES_TABLE);
    if (hasMeta || hasRules) {
      // Either already fully migrated (validate + no-op) or partial/corrupt
      // (requirePolicySchema/rowsFromDb/compile raise without modifying).
      requirePolicySchema(db);
      compileDbRows(rowsFromDb(db));
      return { migrated: false, alreadyMigrated: true, backup: null, ruleCount: rowsFromDb(db).length };
    }
    fs.mkdirSync(backupDir ?? path.dirname(dbPath), { recursive: true });
    const stamp = now().toISOString().replace(/[:.]/g, "-");
    backupPath = path.join(backupDir ?? path.dirname(dbPath), `${path.basename(dbPath)}.pre-policy-${stamp}-${process.pid}.bak.sqlite`);
    db.exec(`VACUUM INTO '${backupPath.replaceAll("'", "''")}'`);
    const seed = policySeedRows();
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const ddl of POLICY_TABLE_DDL) db.exec(ddl);
      db.prepare("INSERT INTO policy_meta(key,value) VALUES('schema_version',?)").run(POLICY_DB_SCHEMA_VERSION);
      const ins = db.prepare("INSERT INTO policy_rules(id,level,target_json,ordinal,reason,code) VALUES(?,?,?,?,?,?)");
      for (const r of seed) ins.run(r.id, r.level, JSON.stringify(r.target), r.ordinal, r.reason, r.code);
      compileDbRows(rowsFromDb(db));
      db.exec("COMMIT");
    } catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; }
    return { migrated: true, alreadyMigrated: false, backup: backupPath, ruleCount: seed.length };
  } catch (e) {
    if (e instanceof GatewayError) throw e;
    fail(String(e?.message || e));
  } finally { try { db.close(); } catch {} }
}
