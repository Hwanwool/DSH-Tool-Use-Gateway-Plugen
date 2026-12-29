import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { GatewayError } from "./errors.mjs";

// The allow list lives in the same exe-path tools.db as the gateway policy
// tables, but it is deliberately an independent table and migration. The
// runtime guard reads this table on demand for an active captain call; the
// seed below is used ONLY by the explicit administrator migration.
export const CAPTAIN_GUARD_ALLOW_SCHEMA = "external-tool-gateway/captain-guard-allow-tools-v1";
export const CAPTAIN_GUARD_ALLOW_TABLE = "captain_guard_allow_tools";
export const CAPTAIN_GUARD_ALLOW_TABLE_DDL = `CREATE TABLE IF NOT EXISTS captain_guard_allow_tools (
  tool TEXT PRIMARY KEY,
  ordinal INTEGER NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  metadata_json TEXT NOT NULL DEFAULT '{}'
)`;
export const CAPTAIN_GUARD_ALLOW_TOOL_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/;

const BASE_COORDINATION_TOOLS = Object.freeze([
  "agent_teams_create",
  "agent_teams_approve",
  "agent_teams_edit_plan",
  "agent_teams_add_member",
  "agent_teams_remove_member",
  "agent_teams_create_task",
  "agent_teams_reassign_task",
  "agent_teams_claim_task",
  "agent_teams_update_task",
  "agent_teams_amend_task",
  "agent_teams_send_message",
  "agent_teams_status",
  "agent_teams_resume",
  "agent_teams_delete",
  "ask_user_question",
  "present",
  "todo_write",
  "skill",
]);

export const CAPTAIN_GUARD_BASE_ALLOWED_TOOLS = BASE_COORDINATION_TOOLS;

// Initial seed: the previous 18 coordination defaults plus the user-approved
// external_tool gateway name and the user-requested compress tool.
export const CAPTAIN_GUARD_ALLOWED_TOOLS = Object.freeze([
  ...BASE_COORDINATION_TOOLS,
  "external_tool",
  "compress",
]);

export const CAPTAIN_GUARD_SEED_ALLOWED_TOOLS = CAPTAIN_GUARD_ALLOWED_TOOLS;

const SEED_DESCRIPTIONS = Object.freeze({
  agent_teams_create: "AgentTeams: create team",
  agent_teams_approve: "AgentTeams: approve plan",
  agent_teams_edit_plan: "AgentTeams: edit plan",
  agent_teams_add_member: "AgentTeams: add member",
  agent_teams_remove_member: "AgentTeams: remove member",
  agent_teams_create_task: "AgentTeams: create task",
  agent_teams_reassign_task: "AgentTeams: reassign task",
  agent_teams_claim_task: "AgentTeams: claim task",
  agent_teams_update_task: "AgentTeams: update task",
  agent_teams_amend_task: "AgentTeams: amend task",
  agent_teams_send_message: "AgentTeams: send message",
  agent_teams_status: "AgentTeams: team status and diagnostics",
  agent_teams_resume: "AgentTeams: resume member",
  agent_teams_delete: "AgentTeams: delete team",
  ask_user_question: "Ask the user a question",
  present: "Present deliverables",
  todo_write: "Update task checklist",
  skill: "Load a skill",
  external_tool: "Query/run the registered external tool gateway (user-approved)",
  compress: "Context compression (model self-maintenance)",
});

export function isCaptainAllowToolName(value) {
  return typeof value === "string" && CAPTAIN_GUARD_ALLOW_TOOL_PATTERN.test(value);
}

/** Immutable initial seed (20 rows). Read by explicit migration/import only. */
export function captainAllowSeedRows() {
  return CAPTAIN_GUARD_ALLOWED_TOOLS.map((tool, index) => ({
    tool,
    ordinal: (index + 1) * 10,
    description: SEED_DESCRIPTIONS[tool] ?? "",
    metadata: {},
  }));
}

function reasonFor(error) {
  const message = String(error?.message || error || "");
  if (
    error?.errcode === 5
    || error?.errcode === 6
    || /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(message)
  ) return "BUSY";
  return "SQLITE";
}

function fail(message, reason = "INVALID") {
  throw new GatewayError("CONFIG_INVALID", `队长允许清单数据库非法（fail-closed）：${message}`, { reason });
}

function tableNames(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name);
}

function requireCaptainAllowSchema(db) {
  const tables = tableNames(db);
  if (!tables.includes(CAPTAIN_GUARD_ALLOW_TABLE)) {
    fail(
      `缺少 ${CAPTAIN_GUARD_ALLOW_TABLE} 表；请先由管理员运行 scripts/policy-db.mjs captain-migrate --db <tools.db>`,
      "TABLE_MISSING",
    );
  }
  const columns = db.prepare(`PRAGMA table_info(${CAPTAIN_GUARD_ALLOW_TABLE})`).all().map((row) => row.name);
  for (const column of ["tool", "ordinal", "description", "metadata_json"]) {
    if (!columns.includes(column)) fail(`${CAPTAIN_GUARD_ALLOW_TABLE} 表结构不兼容：缺少 ${column}`, "SCHEMA_INVALID");
  }
}

function rowsFromDb(db) {
  let raw;
  try {
    raw = db.prepare(
      `SELECT tool, ordinal, description, metadata_json FROM ${CAPTAIN_GUARD_ALLOW_TABLE} ORDER BY ordinal, tool`,
    ).all();
  } catch (error) {
    fail(`无法读取 ${CAPTAIN_GUARD_ALLOW_TABLE}：${String(error?.message || error)}`, reasonFor(error));
  }
  const tools = new Set();
  const ordinals = new Set();
  const rows = raw.map((row, index) => {
    if (!isCaptainAllowToolName(row.tool)) fail(`${CAPTAIN_GUARD_ALLOW_TABLE}[${index}].tool 非法`, "INVALID_ROW");
    if (tools.has(row.tool)) fail(`允许工具重复：${row.tool}`, "INVALID_ROW");
    tools.add(row.tool);
    if (!Number.isSafeInteger(row.ordinal) || row.ordinal < 0) {
      fail(`允许工具 ${row.tool} 的 ordinal 不是非负安全整数`, "INVALID_ROW");
    }
    if (ordinals.has(row.ordinal)) fail(`允许工具 ordinal 重复：${row.ordinal}`, "INVALID_ROW");
    ordinals.add(row.ordinal);
    if (typeof row.description !== "string") fail(`允许工具 ${row.tool} 的 description 类型非法`, "INVALID_ROW");
    if (typeof row.metadata_json !== "string") fail(`允许工具 ${row.tool} 的 metadata_json 类型非法`, "BAD_METADATA");
    let metadata;
    try {
      metadata = JSON.parse(row.metadata_json);
    } catch {
      fail(`允许工具 ${row.tool} 的 metadata_json 不是有效 JSON`, "BAD_METADATA");
    }
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
      fail(`允许工具 ${row.tool} 的 metadata_json 必须是 JSON 对象`, "BAD_METADATA");
    }
    return Object.freeze({
      tool: row.tool,
      ordinal: row.ordinal,
      description: row.description,
      metadata: Object.freeze(metadata),
    });
  });
  return Object.freeze(rows);
}

function openReadOnly(dbPath) {
  if (typeof dbPath !== "string" || !path.isAbsolute(dbPath)) {
    fail("tools.db 路径必须是绝对路径", "DB_PATH_INVALID");
  }
  if (!fs.existsSync(dbPath)) {
    fail("数据库文件不存在；请先由管理员迁移，网关不会自动创建/改写 tools.db", "DB_MISSING");
  }
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
  } catch (error) {
    fail(`无法只读打开数据库：${String(error?.message || error)}`, reasonFor(error));
  }
  try {
    // Short timeout: a read-only guard decision must not stall the Host tool
    // pipeline behind a writer. BUSY is handled by the guard as last-good.
    db.exec("PRAGMA busy_timeout = 25");
  } catch (error) {
    try { db.close(); } catch {}
    fail(`无法设置只读查询超时：${String(error?.message || error)}`, reasonFor(error));
  }
  return db;
}

/**
 * Read-only runtime read. Opens an independent SQLite connection, validates
 * the whole allow table, and closes it before returning. Never writes, creates
 * tables, seeds rows, or falls back to code defaults.
 */
export function readCaptainAllowRows(dbPath) {
  let db;
  try {
    db = openReadOnly(dbPath);
    requireCaptainAllowSchema(db);
    return rowsFromDb(db);
  } catch (error) {
    if (error instanceof GatewayError) throw error;
    fail(String(error?.message || error), reasonFor(error));
  } finally {
    if (db) try { db.close(); } catch {}
  }
}

/** Runtime helper: the current authoritative allow names from tools.db. */
export function loadCaptainAllowTools(dbPath) {
  return Object.freeze(readCaptainAllowRows(dbPath).map((row) => row.tool));
}

/** Read-only listing for administrators/tests. */
export function listCaptainAllowTools(dbPath) {
  const tools = readCaptainAllowRows(dbPath).map((row) => ({
    tool: row.tool,
    ordinal: row.ordinal,
    description: row.description,
    metadata: row.metadata,
  }));
  return { schema: CAPTAIN_GUARD_ALLOW_SCHEMA, toolCount: tools.length, tools };
}

function backupName(dbPath, backupDir, label, now) {
  const dir = backupDir ?? path.dirname(dbPath);
  fs.mkdirSync(dir, { recursive: true });
  const stamp = now().toISOString().replace(/[:.]/g, "-");
  const nonce = crypto.randomUUID().slice(0, 8);
  return path.join(dir, `${path.basename(dbPath)}.${label}-${stamp}-${process.pid}-${nonce}.bak.sqlite`);
}

function vacuumInto(db, target) {
  db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`);
}

function openWritable(dbPath) {
  if (typeof dbPath !== "string" || !path.isAbsolute(dbPath)) fail("tools.db 路径必须是绝对路径", "DB_PATH_INVALID");
  if (!fs.existsSync(dbPath)) fail("数据库文件不存在；不会自动创建 tools.db", "DB_MISSING");
  let db;
  try {
    db = new DatabaseSync(dbPath);
    db.exec("PRAGMA busy_timeout = 5000");
  } catch (error) {
    try { db?.close(); } catch {}
    fail(`无法打开数据库：${String(error?.message || error)}`, reasonFor(error));
  }
  return db;
}

/**
 * Idempotent explicit administrator migration. A consistent VACUUM INTO backup
 * is made before the first creation of captain_guard_allow_tools and its 20
 * seed rows (including compress at ordinal 200). Existing valid tables are a
 * validated no-op (deleted rows are never re-seeded); invalid/partial tables
 * fail without writes.
 */
export function migrateCaptainAllowDb(dbPath, { backupDir = undefined, now = () => new Date() } = {}) {
  let db;
  let backupPath = null;
  try {
    db = openWritable(dbPath);
    const tables = tableNames(db);
    for (const required of ["tools", "examples", "locations"]) {
      if (!tables.includes(required)) {
        fail(`不是有效 exe-path 登记库：缺少 ${required}`, "SCHEMA_INVALID");
      }
    }
    if (tables.includes(CAPTAIN_GUARD_ALLOW_TABLE)) {
      requireCaptainAllowSchema(db);
      const rows = rowsFromDb(db);
      return {
        migrated: false,
        alreadyMigrated: true,
        backup: null,
        toolCount: rows.length,
        schema: CAPTAIN_GUARD_ALLOW_SCHEMA,
      };
    }
    backupPath = backupName(dbPath, backupDir, "pre-captain-guard", now);
    vacuumInto(db, backupPath);
    const seed = captainAllowSeedRows();
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(CAPTAIN_GUARD_ALLOW_TABLE_DDL);
      const insert = db.prepare(
        "INSERT INTO captain_guard_allow_tools(tool,ordinal,description,metadata_json) VALUES(?,?,?,?)",
      );
      for (const row of seed) {
        insert.run(row.tool, row.ordinal, row.description, JSON.stringify(row.metadata));
      }
      rowsFromDb(db);
      db.exec("COMMIT");
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch {}
      throw error;
    }
    return {
      migrated: true,
      alreadyMigrated: false,
      backup: backupPath,
      toolCount: seed.length,
      schema: CAPTAIN_GUARD_ALLOW_SCHEMA,
    };
  } catch (error) {
    if (error instanceof GatewayError) throw error;
    fail(String(error?.message || error), reasonFor(error));
  } finally {
    if (db) try { db.close(); } catch {}
  }
}

/**
 * Transactional administrator mutation with a backup before any write. The
 * complete allow table is re-validated before COMMIT; invalid rows roll back.
 */
export function mutateCaptainAllowDb(
  dbPath,
  fn,
  { backup = true, backupDir = undefined, now = () => new Date() } = {},
) {
  let db;
  let backupPath = null;
  try {
    db = openWritable(dbPath);
    requireCaptainAllowSchema(db);
    if (backup) {
      backupPath = backupName(dbPath, backupDir, "captain-allow-backup", now);
      vacuumInto(db, backupPath);
    }
    db.exec("BEGIN IMMEDIATE");
    let result;
    try {
      result = fn(db);
      rowsFromDb(db);
      db.exec("COMMIT");
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch {}
      throw error;
    }
    return { ...result, backup: backupPath };
  } catch (error) {
    if (error instanceof GatewayError) throw error;
    fail(String(error?.message || error), reasonFor(error));
  } finally {
    if (db) try { db.close(); } catch {}
  }
}
