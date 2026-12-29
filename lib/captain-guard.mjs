import fs from "node:fs";
import path from "node:path";
import {
  CAPTAIN_GUARD_ALLOWED_TOOLS,
  loadCaptainAllowTools,
} from "./captain-allow-db.mjs";

export { CAPTAIN_GUARD_ALLOWED_TOOLS };

// Captain Tool Guard v1 is deliberately narrower than the gateway's three-tier
// policy. It is a Host-only, coordination-only allowlist for the captain of an
// active AgentTeams team. It never creates a gateway request or bypasses the
// gateway: an allowed tool simply falls through to its normal pipeline.
export const CAPTAIN_GUARD_POLICY_VERSION = "captain-tool-guard-v1";
export const CAPTAIN_GUARD_ERROR_CODE = "CAPTAIN_TOOL_DENIED";
export const CAPTAIN_GUARD_LOG_REASON = "captain_tool_forbidden";
export const CAPTAIN_GUARD_DENY_REASON =
  "队长只能协调；请使用团队成员完成这项工作，不要自己执行或重试本工具。";
export const CAPTAIN_GUARD_DEFAULT_STATE_DIR = ".agent-teams";
export const CAPTAIN_GUARD_DEFAULT_LOG_FILE = "captain-guard.jsonl";

export const CAPTAIN_GUARD_ACTIVE_PHASES = Object.freeze([
  "staged",
  "running",
  "paused",
  "pausing",
  "resuming",
  "partial",
  "halted",
  "escalated",
]);

const ACTIVE_PHASES = new Set(CAPTAIN_GUARD_ACTIVE_PHASES);
const MAX_ANCESTRY_DEPTH = 32;

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Host-scoped, synchronous captain guard.
 *
 * Team snapshots are read from memory and refreshed by fs.watch + the team
 * poller. The allow list is intentionally different: tools.db is its sole
 * authority, so an active captain decision reads it synchronously and
 * read-only on demand. There is no allow-list cache, timer or background
 * poller; a committed external DB change is visible on the next captain call.
 */
export class CaptainToolGuard {
  constructor(guardConfig = {}, options = {}) {
    const cfg = isPlainObject(guardConfig) ? guardConfig : {};
    this.config = Object.freeze({
      enabled: cfg.enabled !== false,
      logEnabled: cfg.logEnabled !== false,
      stateDir: nonEmptyString(cfg.stateDir) ?? CAPTAIN_GUARD_DEFAULT_STATE_DIR,
      logPath: nonEmptyString(cfg.logPath) ?? null,
      allowTools: Object.freeze(
        Array.isArray(cfg.allowTools)
          ? [...new Set(cfg.allowTools.filter((name) => typeof name === "string" && name.length > 0))]
          : [],
      ),
    });
    this.enabled = this.config.enabled;
    this.ctx = options.ctx ?? null;
    this.fs = options.fs ?? fs;
    this.now = options.now ?? (() => Date.now());
    this.logger = options.logger ?? this.ctx?.logger ?? null;
    this.debounceMs = Number.isFinite(options.debounceMs) && options.debounceMs >= 0 ? options.debounceMs : 40;
    this.pollIntervalMs = Number.isFinite(options.pollIntervalMs) && options.pollIntervalMs >= 0 ? options.pollIntervalMs : 500;
    this.watchEnabled = options.watch !== false;
    this.initialCwds = Array.isArray(options.cwds)
      ? options.cwds.filter((cwd) => typeof cwd === "string" && path.isAbsolute(cwd))
      : [];
    this.registryPath = nonEmptyString(options.registryPath) ?? null;
    // Last-known-good snapshot only. It is never seeded from code defaults;
    // before a successful DB read this is empty (fail-closed).
    this.allowedTools = new Set();
    this._allowToolsLoaded = false;

    this.snapshots = new Map();
    this.roots = new Set();
    this.watchers = new Map();
    this._debounceTimers = new Map();
    this._sequence = new Map();
    this._sessionHeaders = new Map();
    this._parentLinks = new Map();
    this._warned = new Set();
    this.warnings = [];
    this.started = false;
    this.disposed = false;
    this._pollTimer = null;
    if (this.config.allowTools.length > 0) {
      // profile captainGuard.allowTools used to be additive. It is now ignored
      // for runtime authorization and only recorded as an observable warning.
      this._warnOnce("profile-allowtools-ignored", "CAPTAIN_GUARD_PROFILE_ALLOWLIST_IGNORED", {
        count: this.config.allowTools.length,
      });
    }
  }

  /**
   * Pre-load known workspace roots synchronously, then watch for changes.
   * Synchronous priming closes the cold-start window between plugin reload and
   * the first asynchronous refresh. The returned function is idempotent.
   */
  start() {
    if (this.started || this.disposed) return () => this.dispose();
    this.started = true;
    if (!this.enabled) return () => this.dispose();
    this._reloadAllowToolsSync();
    try {
      for (const cwd of this._discoverCwds()) {
        const root = this._rootForCwd(cwd);
        if (!root) continue;
        this.roots.add(root);
        this._loadRootSync(root);
        this._watchRoot(root);
      }
    } catch (error) {
      this._warnOnce("start", "CAPTAIN_GUARD_START_FAILED", { error: error?.code ?? "UNKNOWN" });
    }
    if (this.pollIntervalMs > 0) {
      this._pollTimer = setInterval(() => this._poll(), this.pollIntervalMs);
      this._pollTimer.unref?.();
    }
    return () => this.dispose();
  }

  /** Stop all watchers/timers and release every handle owned by the guard. */
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
    for (const timer of this._debounceTimers.values()) clearTimeout(timer);
    this._debounceTimers.clear();
    for (const watcher of this.watchers.values()) {
      try { watcher.close(); } catch {}
    }
    this.watchers.clear();
    this.roots.clear();
    this.snapshots.clear();
  }

  /**
   * Public async refresh for tests or callers that want a barrier after a
   * filesystem change. Normal operation uses fs.watch + the unref'ed poller.
   */
  async refresh() {
    if (!this.enabled || this.disposed) return;
    this._reloadAllowToolsSync();
    for (const cwd of this._discoverCwds()) {
      const root = this._rootForCwd(cwd);
      if (!root) continue;
      this.roots.add(root);
      this._watchRoot(root);
    }
    await Promise.all([...this.roots].map((root) => this._refreshRoot(root)));
  }

  /**
   * Return null to allow, or a public denial record (also appended to the
   * captain-guard JSONL when logging is enabled). No exceptions escape.
   */
  decide(exec) {
    if (!this.enabled || this.disposed) return null;
    try {
      const session = exec?.agent?.session;
      if (!isPlainObject(session)) return null;
      const header = isPlainObject(session.header) ? session.header : {};
      const sessionId = nonEmptyString(session.id) ?? nonEmptyString(header.id);
      if (!sessionId) return null;
      const tool = typeof exec?.name === "string" ? exec.name : "<invalid>";
      const cwd = nonEmptyString(header.cwd);
      if (!cwd) return null;
      const root = this._rootForCwd(cwd);
      if (!root) return null;
      if (!this.snapshots.has(root)) {
        this._observeRoot(root);
        return null;
      }
      const teams = this.snapshots.get(root);
      if (!Array.isArray(teams) || teams.length === 0) return null;

      this._rememberSessions();
      const ancestry = this._ancestry(session);
      const teamIds = [];
      for (const team of teams) {
        if (this._teamLeadMatch(team, sessionId, header, ancestry)) teamIds.push(team.teamId);
      }
      if (teamIds.length === 0) return null;
      // Only an actual active-team captain reaches the allow-list read. DB
      // errors before any good snapshot leave allowedTools empty (fail-closed);
      // later errors keep the last-known-good Set and raise one warning.
      this._reloadAllowToolsSync();
      if (this.allowedTools.has(tool)) return null;
      teamIds.sort();
      const denial = {
        code: CAPTAIN_GUARD_ERROR_CODE,
        reason: CAPTAIN_GUARD_DENY_REASON,
        policyVersion: CAPTAIN_GUARD_POLICY_VERSION,
        sessionId,
        agentId: nonEmptyString(exec?.agent?.id) ?? sessionId,
        teamId: teamIds[0],
        teamIds,
        tool,
      };
      this._appendDenial(denial);
      return denial;
    } catch (error) {
      this._warnOnce("decide", "CAPTAIN_GUARD_DECIDE_FAILED", { error: error?.code ?? "UNKNOWN" });
      // The guard must never crash the Host pipeline. Identity/state parsing is
      // relaxed v1; malformed calls still pass through the normal gateway rules.
      return null;
    }
  }

  /** Convert a denial to the synchronous ctx.tools.guard return shape. */
  guardDecision(denial) {
    if (!denial) return undefined;
    return { reason: CAPTAIN_GUARD_DENY_REASON, info: { code: CAPTAIN_GUARD_ERROR_CODE } };
  }

  /** Convert a denial to the tools/pre-execute deny shape. */
  preDecision(denial) {
    if (!denial) return undefined;
    return { kind: "deny", reason: CAPTAIN_GUARD_DENY_REASON, info: { code: CAPTAIN_GUARD_ERROR_CODE } };
  }

  _rootForCwd(cwd) {
    if (typeof cwd !== "string" || !cwd || !path.isAbsolute(cwd)) return null;
    try {
      const stateDir = this.config.stateDir;
      if (stateDir.includes("\0")) return null;
      if (path.isAbsolute(stateDir)) {
        const root = path.normalize(stateDir);
        if (root.startsWith("\\\\?\\") || root.startsWith("\\\\.\\")) return null;
        return root;
      }
      return path.resolve(cwd, stateDir);
    } catch {
      return null;
    }
  }

  _discoverCwds() {
    const cwds = new Set(this.initialCwds);
    try { cwds.add(process.cwd()); } catch {}
    try {
      const agents = this.ctx?.agents;
      const list = typeof agents?.list === "function" ? agents.list() : Array.isArray(agents) ? agents : [];
      if (Array.isArray(list)) {
        for (const item of list) {
          const cwd = nonEmptyString(item?.session?.header?.cwd)
            ?? nonEmptyString(item?.header?.cwd)
            ?? nonEmptyString(item?.cwd);
          if (cwd) cwds.add(cwd);
        }
      }
    } catch {}
    return [...cwds].filter((cwd) => path.isAbsolute(cwd));
  }

  _observeRoot(root) {
    this.roots.add(root);
    this._watchRoot(root);
    this._refreshRoot(root);
  }

  _poll() {
    if (this.disposed) return;
    for (const cwd of this._discoverCwds()) {
      const root = this._rootForCwd(cwd);
      if (root && !this.roots.has(root)) this.roots.add(root);
    }
    for (const root of this.roots) this._refreshRoot(root);
  }

  _debounceRoot(root) {
    if (this.disposed) return;
    const old = this._debounceTimers.get(root);
    if (old) clearTimeout(old);
    const timer = setTimeout(() => {
      this._debounceTimers.delete(root);
      this._refreshRoot(root);
    }, this.debounceMs);
    timer.unref?.();
    this._debounceTimers.set(root, timer);
  }

  _watchRoot(root) {
    if (!this.watchEnabled || this.disposed || this.watchers.has(root)) return;
    let watcher;
    try {
      watcher = this.fs.watch(root, { recursive: true, persistent: false }, () => this._debounceRoot(root));
    } catch {
      try {
        watcher = this.fs.watch(root, { persistent: false }, () => this._debounceRoot(root));
      } catch (error) {
        // The state directory may not exist yet; the unref'ed poller will pick
        // it up once AgentTeams creates it.
        if (error?.code !== "ENOENT") {
          this._warnOnce(`watch:${root}`, "CAPTAIN_GUARD_WATCH_FAILED", { error: error?.code ?? "UNKNOWN" });
        }
        return;
      }
    }
    watcher.on?.("error", (error) => {
      this.watchers.delete(root);
      try { watcher.close(); } catch {}
      this._warnOnce(`watcher:${root}`, "CAPTAIN_GUARD_WATCHER_ERROR", { error: error?.code ?? "UNKNOWN" });
    });
    watcher.unref?.();
    this.watchers.set(root, watcher);
  }

  _nextSequence(root) {
    const seq = (this._sequence.get(root) ?? 0) + 1;
    this._sequence.set(root, seq);
    return seq;
  }

  _loadRootSync(root) {
    const seq = this._nextSequence(root);
    let entries;
    try {
      entries = this.fs.readdirSync(root, { withFileTypes: true });
    } catch (error) {
      if (error?.code !== "ENOENT") {
        this._warnOnce(`readdir:${root}`, "CAPTAIN_GUARD_STATE_UNREADABLE", { error: error?.code ?? "UNKNOWN" });
      }
      this.snapshots.set(root, Object.freeze([]));
      return;
    }
    const teams = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === "archive" || entry.name.startsWith(".")) continue;
      const file = path.join(root, entry.name, "team.json");
      let text;
      try {
        text = this.fs.readFileSync(file, "utf8");
      } catch (error) {
        if (error?.code !== "ENOENT") {
          this._warnOnce(`read:${file}`, "CAPTAIN_GUARD_STATE_UNREADABLE", { teamId: entry.name, error: error?.code ?? "UNKNOWN" });
        }
        continue;
      }
      const result = this._normalizeTeam(text, entry.name, file);
      if (result.team) teams.push(result.team);
    }
    if (this._sequence.get(root) !== seq) return;
    teams.sort((a, b) => a.teamId.localeCompare(b.teamId));
    this.snapshots.set(root, Object.freeze(teams));
  }

  async _refreshRoot(root) {
    if (this.disposed) return;
    const seq = this._nextSequence(root);
    let entries;
    try {
      entries = await this.fs.promises.readdir(root, { withFileTypes: true });
    } catch (error) {
      if (error?.code !== "ENOENT") {
        this._warnOnce(`readdir:${root}`, "CAPTAIN_GUARD_STATE_UNREADABLE", { error: error?.code ?? "UNKNOWN" });
      }
      if (!this.disposed && this._sequence.get(root) === seq) {
        this.snapshots.set(root, Object.freeze([]));
      }
      return;
    }
    const teams = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === "archive" || entry.name.startsWith(".")) continue;
      const file = path.join(root, entry.name, "team.json");
      let text;
      try {
        text = await this.fs.promises.readFile(file, "utf8");
      } catch (error) {
        if (error?.code !== "ENOENT") {
          this._warnOnce(`read:${file}`, "CAPTAIN_GUARD_STATE_UNREADABLE", { teamId: entry.name, error: error?.code ?? "UNKNOWN" });
        }
        continue;
      }
      const result = this._normalizeTeam(text, entry.name, file);
      if (result.team) teams.push(result.team);
    }
    if (this.disposed || this._sequence.get(root) !== seq) return;
    teams.sort((a, b) => a.teamId.localeCompare(b.teamId));
    this.snapshots.set(root, Object.freeze(teams));
    this._watchRoot(root);
  }

  _normalizeTeam(text, directoryId, file) {
    let raw;
    try {
      raw = JSON.parse(text);
    } catch {
      this._warnOnce(`json:${file}`, "CAPTAIN_GUARD_STATE_INVALID_JSON", { teamId: directoryId });
      return { team: null };
    }
    if (!isPlainObject(raw)) {
      this._warnOnce(`object:${file}`, "CAPTAIN_GUARD_STATE_INVALID", { teamId: directoryId });
      return { team: null };
    }
    const captainSessionId = nonEmptyString(raw.captainSessionId);
    if (!captainSessionId) {
      this._warnOnce(`captain:${file}`, "CAPTAIN_GUARD_STATE_INVALID", { teamId: directoryId });
      return { team: null };
    }
    // AgentTeams phase is normally staged/running. Treat the documented
    // paused/pausing/resuming/partial/halted/escalated states as still active;
    // only records in the active directory participate (archive is skipped).
    const phase = raw.phase !== undefined ? raw.phase : raw.stage !== undefined ? raw.stage : "running";
    if (typeof phase !== "string") {
      this._warnOnce(`phase:${file}`, "CAPTAIN_GUARD_STATE_INVALID", { teamId: directoryId });
      return { team: null };
    }
    // "archived" is the documented inactive phase and is ignored quietly. Any
    // other unknown or malformed phase keeps the lenient v1 fail-open result,
    // but must be observable once per file instead of silently opening access.
    if (phase === "archived") return { team: null };
    if (!ACTIVE_PHASES.has(phase)) {
      this._warnOnce(`phase:${file}`, "CAPTAIN_GUARD_STATE_INVALID", { teamId: directoryId });
      return { team: null };
    }
    if (raw.members !== undefined && !Array.isArray(raw.members)) {
      this._warnOnce(`members:${file}`, "CAPTAIN_GUARD_STATE_INVALID", { teamId: directoryId });
      return { team: null };
    }
    const memberIds = [];
    const seen = new Set();
    for (const member of Array.isArray(raw.members) ? raw.members : []) {
      const id = isPlainObject(member) ? nonEmptyString(member.id) : undefined;
      if (id && !seen.has(id)) {
        seen.add(id);
        memberIds.push(id);
      }
    }
    const teamId = nonEmptyString(raw.id) ?? directoryId;
    return {
      team: Object.freeze({
        teamId,
        captainSessionId,
        memberIds: Object.freeze(memberIds),
      }),
    };
  }

  _rememberSessions() {
    try {
      const agents = this.ctx?.agents;
      const list = typeof agents?.list === "function" ? agents.list() : Array.isArray(agents) ? agents : [];
      if (!Array.isArray(list)) return;
      for (const item of list) {
        const session = item?.session ?? item;
        if (!isPlainObject(session)) continue;
        const id = nonEmptyString(session.id) ?? nonEmptyString(session.header?.id);
        if (!id) continue;
        if (isPlainObject(session.header)) this._sessionHeaders.set(id, session.header);
        const parent = nonEmptyString(session.header?.parentSession);
        if (parent) this._parentLinks.set(id, parent);
      }
    } catch {}
  }

  _liveHeader(id) {
    try {
      const agents = this.ctx?.agents;
      if (typeof agents?.get === "function") {
        const found = agents.get(id);
        if (found && typeof found.then !== "function") {
          const session = found.session ?? found;
          if (isPlainObject(session?.header)) return session.header;
        }
      }
    } catch {}
    try {
      const sessions = typeof this.ctx?.get === "function" ? this.ctx.get("sessions") : this.ctx?.sessions;
      if (typeof sessions?.get === "function") {
        const found = sessions.get(id);
        if (found && typeof found.then !== "function") {
          const header = found.header ?? found.session?.header;
          if (isPlainObject(header)) return header;
        }
      }
    } catch {}
    return this._sessionHeaders.get(id);
  }

  _ancestry(session) {
    const selfId = nonEmptyString(session?.id) ?? nonEmptyString(session?.header?.id);
    const seen = new Set();
    if (selfId) seen.add(selfId);
    const ancestry = [];
    let parent = nonEmptyString(session?.header?.parentSession) ?? (selfId ? this._parentLinks.get(selfId) : undefined);
    let depth = 0;
    while (parent && depth < MAX_ANCESTRY_DEPTH && !seen.has(parent)) {
      ancestry.push(parent);
      seen.add(parent);
      depth += 1;
      const header = this._sessionHeaders.get(parent) ?? this._liveHeader(parent);
      if (header && isPlainObject(header)) {
        if (!this._sessionHeaders.has(parent)) this._sessionHeaders.set(parent, header);
        const next = nonEmptyString(header.parentSession);
        if (next) this._parentLinks.set(parent, next);
        parent = next;
      } else {
        parent = this._parentLinks.get(parent);
      }
    }
    return ancestry;
  }

  _isTopLevel(header) {
    return header.origin !== "subagent" && (header.delegationDepth ?? 0) === 0;
  }

  /**
   * Synchronous, read-only on-demand authority refresh. No allow-list cache,
   * setTimeout, setInterval or fs.watch is involved. A successful read
   * replaces the last-known-good Set (including with an empty table); a failed
   * read keeps the last-known-good Set, or remains empty on first failure.
   */
  _reloadAllowToolsSync() {
    if (!this.registryPath) {
      this._warnOnce("allow:missing-path", "CAPTAIN_GUARD_ALLOWLIST_UNAVAILABLE", {
        reason: "DB_PATH_INVALID",
      });
      return false;
    }
    try {
      this.allowedTools = new Set(loadCaptainAllowTools(this.registryPath));
      this._allowToolsLoaded = true;
      return true;
    } catch (error) {
      const reason = error?.details?.reason ?? error?.code ?? "UNKNOWN";
      if (this._allowToolsLoaded) {
        this._warnOnce(`allow-refresh:${this.registryPath}:${reason}`, "CAPTAIN_GUARD_ALLOWLIST_REFRESH_FAILED", { reason });
      } else {
        this._warnOnce(`allow-initial:${this.registryPath}:${reason}`, "CAPTAIN_GUARD_ALLOWLIST_UNAVAILABLE", { reason });
      }
      return false;
    }
  }

  /**
   * Mirrors @nanmicoder/dsh-agent-teams lineage v1:
   *  - a listed member is never the lead (even if retired);
   *  - the captain session itself is the lead;
   *  - a subagent/delegated session is never the lead;
   *  - an ancestor listed as a member never becomes lead;
   *  - only a top-level fork whose ancestry includes the captain is the lead.
   */
  _teamLeadMatch(team, sessionId, header, ancestry) {
    if (team.memberIds.includes(sessionId)) return false;
    if (team.captainSessionId === sessionId) return true;
    if (!this._isTopLevel(header)) return false;
    if (ancestry.some((id) => team.memberIds.includes(id))) return false;
    return ancestry.includes(team.captainSessionId);
  }

  _time() {
    try {
      const date = new Date(this.now());
      return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
    } catch {
      return new Date().toISOString();
    }
  }

  _appendDenial(denial) {
    if (!this.config.logEnabled || !this.config.logPath) return;
    const record = {
      time: this._time(),
      policyVersion: CAPTAIN_GUARD_POLICY_VERSION,
      type: "captain-guard-denied",
      sessionId: denial.sessionId,
      agentId: denial.agentId,
      teamId: denial.teamId,
      teamIds: denial.teamIds,
      tool: denial.tool,
      code: CAPTAIN_GUARD_ERROR_CODE,
      // Machine-readable reason only: never copy the full user-facing message
      // (or any tool arguments) into this coordination-audit log.
      reason: CAPTAIN_GUARD_LOG_REASON,
    };
    try {
      this.fs.mkdirSync(path.dirname(this.config.logPath), { recursive: true });
      this.fs.appendFileSync(this.config.logPath, JSON.stringify(record) + "\n", "utf8");
    } catch (error) {
      // Logging failure must never weaken the guard. Keep an in-memory warning;
      // the denial still returns immediately below.
      this._warnOnce("append-denial", "CAPTAIN_GUARD_LOG_FAILED", { error: error?.code ?? "UNKNOWN" });
    }
  }

  _warnOnce(key, code, detail = {}) {
    let marker;
    try { marker = JSON.stringify(detail); } catch { marker = ""; }
    const dedupeKey = `${key}:${marker}`;
    if (this._warned.has(dedupeKey)) return;
    this._warned.add(dedupeKey);
    const record = {
      time: this._time(),
      event: "captain_guard_warning",
      policyVersion: CAPTAIN_GUARD_POLICY_VERSION,
      code,
      ...detail,
    };
    this.warnings.push(record);
    if (this.warnings.length > 100) this.warnings.shift();
    try {
      const logger = this.logger;
      if (logger && typeof logger.warn === "function") {
        logger.warn(`[captain-guard] ${code}${detail.teamId ? ` (${detail.teamId})` : ""}`);
      }
    } catch {}
  }
}

export default CaptainToolGuard;
