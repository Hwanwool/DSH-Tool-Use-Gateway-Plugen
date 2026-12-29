#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

// Administrator-run, additive bootstrap for the two gateway tables introduced
// after the original registry. It never edits base registry rows or existing
// gateway tables. The SQL files are also shipped for packaging/review.
const SQL_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "sql");
const REQUIRED_TABLES = Object.freeze([
  "tools",
  "examples",
  "locations",
  "policy_meta",
  "policy_rules",
]);
const TARGETS = Object.freeze([
  { table: "captain_guard_allow_tools", file: "captain_guard_allow_tools.sql", expectedRows: 20 },
  { table: "network_locations", file: "network_locations.sql", expectedRows: 1 },
]);
const OUTPUT_SCHEMA = "external-tool-gateway/install-tools-db-v1";

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function tableMap(db) {
  return new Map(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
      .map((row) => [String(row.name).toLowerCase(), String(row.name)]),
  );
}

function rowCount(db, actualName) {
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM "${actualName.replaceAll('"', '""')}"`).get().n);
}

/**
 * Apply the additive tables to an existing absolute tools.db path.
 * Each target is decided independently: an existing table (whatever its rows)
 * is only counted and never modified; an absent table is created and seeded.
 * Missing tables are handled in one immediate transaction after a consistent
 * VACUUM INTO backup. Re-running is a no-op with no new backup.
 */
export function installGatewayTables(dbPath, { backupDir = undefined, now = () => new Date() } = {}) {
  check(typeof dbPath === "string" && path.isAbsolute(dbPath), "--db 必须是目标 tools.db 的绝对路径");
  check(!dbPath.includes("\0"), "数据库路径不能包含 NUL");
  check(fs.existsSync(dbPath) && fs.statSync(dbPath).isFile(), `数据库文件不存在或不是普通文件：${dbPath}；不会自动创建 tools.db`);
  if (backupDir !== undefined) {
    check(typeof backupDir === "string" && path.isAbsolute(backupDir), "--backup-dir 必须是绝对目录路径");
  }
  const specs = TARGETS.map((target) => ({
    ...target,
    sql: fs.readFileSync(path.join(SQL_DIR, target.file), "utf8"),
  }));

  let inspection;
  try {
    inspection = new DatabaseSync(dbPath, { readOnly: true });
  } catch (error) {
    throw new Error(`无法只读打开数据库：${error?.message ?? error}`);
  }
  const existingRows = {};
  try {
    const tables = tableMap(inspection);
    for (const required of REQUIRED_TABLES) {
      check(tables.has(required), `不是可安装的 exe-path 登记库：缺少 ${required}（请先初始化登记库并运行 policy-db.mjs migrate）`);
    }
    for (const target of specs) {
      const actual = tables.get(target.table);
      if (actual !== undefined) existingRows[target.table] = rowCount(inspection, actual);
    }
  } finally {
    try { inspection.close(); } catch {}
  }
  const missing = specs.filter((target) => existingRows[target.table] === undefined);
  if (missing.length === 0) {
    return {
      schema: OUTPUT_SCHEMA,
      ok: true,
      db: dbPath,
      changed: false,
      backup: null,
      created: {},
      existing: existingRows,
    };
  }

  const resolvedBackupDir = backupDir ?? path.dirname(dbPath);
  fs.mkdirSync(resolvedBackupDir, { recursive: true });
  const stamp = now().toISOString().replace(/[:.]/g, "-");
  const backupPath = path.join(
    resolvedBackupDir,
    `${path.basename(dbPath)}.pre-gateway-tables-${stamp}-${process.pid}-${crypto.randomBytes(4).toString("hex")}.bak.sqlite`,
  );

  let db;
  try {
    db = new DatabaseSync(dbPath);
  } catch (error) {
    throw new Error(`无法打开数据库进行迁移：${error?.message ?? error}`);
  }
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    // VACUUM INTO is consistent and must run outside a transaction. The
    // destination is new; failure here aborts before any schema/data writes.
    db.exec(`VACUUM INTO '${backupPath.replaceAll("'", "''")}'`);
    db.exec("BEGIN IMMEDIATE");
    const created = {};
    try {
      // Re-check under the write lock so a concurrent installer cannot cause
      // us to seed a table it has just created. Existing tables are untouched.
      const tables = tableMap(db);
      for (const target of missing) {
        if (tables.has(target.table)) {
          const actual = tables.get(target.table);
          existingRows[actual] = rowCount(db, actual);
          continue;
        }
        db.exec(target.sql);
        const count = rowCount(db, target.table);
        check(count === target.expectedRows, `${target.table} 种子行数异常：期望 ${target.expectedRows}，实际 ${count}`);
        if (target.table === "captain_guard_allow_tools") {
          const external = db.prepare("SELECT ordinal, description, metadata_json FROM captain_guard_allow_tools WHERE tool = 'external_tool'").get();
          check(external?.ordinal === 190 && external.metadata_json === "{}", "captain_guard_allow_tools 种子缺少有效的 external_tool 条目");
          const compress = db.prepare("SELECT ordinal, description, metadata_json FROM captain_guard_allow_tools WHERE tool = 'compress'").get();
          check(compress?.ordinal === 200 && compress.description === "Context compression (model self-maintenance)" && compress.metadata_json === "{}", "captain_guard_allow_tools 种子缺少有效的 compress 条目");
        }
        if (target.table === "network_locations") {
          const network = db.prepare("SELECT name, url, purpose, usage FROM network_locations WHERE name = 'mitnc-license'").get();
          check(network?.url === "https://github.com/the-shop/mitnc/blob/5230ebdd3ca877695d18482a0c079fd1074df595/LICENSE" && String(network.purpose).length > 0 && String(network.usage).length > 0, "network_locations 种子缺少有效的 mitnc-license 条目");
        }
        created[target.table] = count;
      }
      db.exec("COMMIT");
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch {}
      throw error;
    }
    const integrityCheck = db.prepare("PRAGMA integrity_check").all().map((row) => Object.values(row)[0]);
    check(integrityCheck.length === 1 && integrityCheck[0] === "ok", `迁移后 integrity_check 异常：${JSON.stringify(integrityCheck)}`);
    return {
      schema: OUTPUT_SCHEMA,
      ok: true,
      db: dbPath,
      changed: Object.keys(created).length > 0,
      backup: backupPath,
      created,
      existing: existingRows,
      integrityCheck,
    };
  } finally {
    try { db.close(); } catch {}
  }
}

const USAGE = [
  "用法（仅管理员、经用户确认后手动执行）：",
  "  node scripts/install-tools-db.mjs --db <绝对 tools.db 路径> [--backup-dir <绝对备份目录>]",
  "",
  "按表判断：captain_guard_allow_tools 与 network_locations 已存在则不改（不补行、不比较、不备份）；",
  "缺失的表才在备份后同一事务内建表并写入种子。不会创建或改动 tools/examples/locations。",
].join("\n");

function parseArgs(argv) {
  let dbPath;
  let backupDir;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--db" || arg === "--backup-dir") {
      const value = argv[i + 1];
      check(value !== undefined && value.length > 0 && !value.startsWith("--"), `${arg} 缺少路径参数`);
      i += 1;
      if (arg === "--db") {
        check(dbPath === undefined, "--db 只能提供一次");
        dbPath = value;
      } else {
        check(backupDir === undefined, "--backup-dir 只能提供一次");
        backupDir = value;
      }
      continue;
    }
    throw new Error(`未知参数：${arg}`);
  }
  check(dbPath !== undefined, "必须显式提供 --db <绝对 tools.db 路径>");
  return { help: false, dbPath, backupDir };
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invokedPath === path.resolve(fileURLToPath(import.meta.url))) {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
      console.log(USAGE);
    } else {
      console.log(JSON.stringify(installGatewayTables(args.dbPath, { backupDir: args.backupDir }), null, 2));
    }
  } catch (error) {
    console.error(`install-tools-db: ${error?.message ?? error}`);
    process.exitCode = 1;
  }
}
