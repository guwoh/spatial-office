import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentProfileConfig } from '@spatial-office/agent-sdk';
import type {
  MissionState,
  MissionTaskSummary,
  RoomState,
  TaskStatus,
} from '@spatial-office/protocol';
import type { StateTransitionRecord } from '../state/room-state-machine.js';

export const CURRENT_SCHEMA_VERSION = 3;

export interface PersistedFloorRow {
  floorKey: string;
  cwd: string;
  label: string;
  updatedAt: string;
}

export interface PersistedRunRow {
  runId: string;
  roomId: string;
  adapter: string;
  profileId: string;
  pid: number | null;
  status: string;
  exitCode: number | null;
  startedAt: string;
  endedAt: string | null;
  reason: string | null;
}

export interface PersistedTransitionRow {
  id: number;
  roomId: string;
  runId: string | null;
  fromStatus: string;
  toStatus: string;
  reason: string;
  source: string;
  version: number;
  timestamp: string;
}

export interface CommandReceiptRow {
  requestId: string;
  clientId: string;
  commandType: string;
  roomId: string | null;
  ok: boolean;
  code: string;
  message: string;
  createdAt: string;
}

export interface BootRecoveryResult {
  interruptedRuns: number;
  interruptedRooms: string[];
  interruptedMissions: string[];
}

export interface PersistedMissionRow {
  missionId: string;
  profile: string;
  state: MissionState;
  version: number;
  createdAt: string;
  updatedAt: string;
  tasks: MissionTaskSummary[];
}

/**
 * SQLite persistence layer using Node 22 built-in node:sqlite (DatabaseSync).
 * WAL mode, parameterized queries, transactional migrations, UTC ISO timestamps.
 * Never persists raw terminal dumps by default.
 */
export class EngineDatabase {
  private readonly db: DatabaseSync;
  private readonly dbPath: string;
  private closed = false;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.migrate();
  }

  getPath(): string {
    return this.dbPath;
  }

  getSchemaVersion(): number {
    const row = this.db
      .prepare('SELECT value FROM schema_meta WHERE key = ?')
      .get('schema_version') as { value?: string } | undefined;
    return row?.value ? Number.parseInt(row.value, 10) : 0;
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);

    const currentVersion = this.getSchemaVersion();
    if (currentVersion >= CURRENT_SCHEMA_VERSION) {
      return;
    }

    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS rooms (
          room_id TEXT PRIMARY KEY,
          agent_id TEXT NOT NULL,
          name TEXT NOT NULL,
          adapter TEXT NOT NULL,
          run_id TEXT,
          version INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL,
          status_reason TEXT,
          state_json TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS runs (
          run_id TEXT PRIMARY KEY,
          room_id TEXT NOT NULL,
          adapter TEXT NOT NULL,
          profile_id TEXT NOT NULL,
          pid INTEGER,
          status TEXT NOT NULL,
          exit_code INTEGER,
          started_at TEXT NOT NULL,
          ended_at TEXT,
          reason TEXT,
          FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_runs_room_id ON runs(room_id);
        CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);

        CREATE TABLE IF NOT EXISTS tasks (
          task_id TEXT PRIMARY KEY,
          room_id TEXT NOT NULL,
          run_id TEXT,
          name TEXT NOT NULL,
          status TEXT NOT NULL,
          progress REAL,
          started_at TEXT,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_tasks_room_id ON tasks(room_id);

        CREATE TABLE IF NOT EXISTS transitions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          room_id TEXT NOT NULL,
          run_id TEXT,
          from_status TEXT NOT NULL,
          to_status TEXT NOT NULL,
          reason TEXT NOT NULL,
          source TEXT NOT NULL,
          version INTEGER NOT NULL,
          timestamp TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_transitions_room_id ON transitions(room_id, id);

        CREATE TABLE IF NOT EXISTS missions (
          mission_id TEXT PRIMARY KEY,
          profile TEXT NOT NULL,
          state TEXT NOT NULL,
          version INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS mission_tasks (
          mission_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          name TEXT NOT NULL,
          status TEXT NOT NULL,
          room_id TEXT,
          depends_on_json TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          exit_code INTEGER,
          gate_passed INTEGER,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (mission_id, task_id),
          FOREIGN KEY (mission_id) REFERENCES missions(mission_id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS command_receipts (
          request_id TEXT NOT NULL,
          client_id TEXT NOT NULL,
          command_type TEXT NOT NULL,
          room_id TEXT,
          ok INTEGER NOT NULL,
          code TEXT NOT NULL,
          message TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (client_id, request_id)
        );
        CREATE INDEX IF NOT EXISTS idx_command_receipts_created ON command_receipts(created_at);

        CREATE TABLE IF NOT EXISTS dynamic_profiles (
          room_id TEXT PRIMARY KEY,
          profile_id TEXT NOT NULL,
          profile_json TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS floors (
          floor_key TEXT PRIMARY KEY,
          cwd TEXT NOT NULL,
          label TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS app_settings (
          key TEXT PRIMARY KEY,
          value_json TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);

      this.db
        .prepare(
          `INSERT INTO schema_meta (key, value, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        )
        .run('schema_version', String(CURRENT_SCHEMA_VERSION), now);

      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  upsertRoom(state: RoomState, updatedAt: string = new Date().toISOString()): void {
    this.db
      .prepare(
        `INSERT INTO rooms (
           room_id, agent_id, name, adapter, run_id, version, status, status_reason, state_json, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(room_id) DO UPDATE SET
           agent_id = excluded.agent_id,
           name = excluded.name,
           adapter = excluded.adapter,
           run_id = excluded.run_id,
           version = excluded.version,
           status = excluded.status,
           status_reason = excluded.status_reason,
           state_json = excluded.state_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        state.roomId,
        state.agentId,
        state.name,
        state.adapter,
        state.runId,
        state.version,
        state.status,
        state.statusReason,
        JSON.stringify(state),
        updatedAt,
      );

    if (state.task.id && state.task.name) {
      this.db
        .prepare(
          `INSERT INTO tasks (task_id, room_id, run_id, name, status, progress, started_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(task_id) DO UPDATE SET
             status = excluded.status,
             progress = excluded.progress,
             updated_at = excluded.updated_at`,
        )
        .run(
          state.task.id,
          state.roomId,
          state.runId,
          state.task.name,
          state.task.status,
          state.task.progress,
          state.task.startedAt,
          updatedAt,
        );
    }
  }

  loadAllRooms(): RoomState[] {
    const rows = this.db
      .prepare('SELECT state_json FROM rooms ORDER BY room_id ASC')
      .all() as Array<{ state_json: string }>;
    return rows.map((r) => JSON.parse(r.state_json) as RoomState);
  }

  deleteRoom(roomId: string): boolean {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      this.db.prepare('DELETE FROM tasks WHERE room_id = ?').run(roomId);
      this.db.prepare('DELETE FROM transitions WHERE room_id = ?').run(roomId);
      this.db.prepare('DELETE FROM dynamic_profiles WHERE room_id = ?').run(roomId);
      const res = this.db.prepare('DELETE FROM rooms WHERE room_id = ?').run(roomId);
      this.db.exec('COMMIT;');
      return Number(res.changes ?? 0) > 0;
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  upsertDynamicProfile(
    roomId: string,
    profile: AgentProfileConfig,
    updatedAt: string = new Date().toISOString(),
  ): void {
    this.db
      .prepare(
        `INSERT INTO dynamic_profiles (room_id, profile_id, profile_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(room_id) DO UPDATE SET
           profile_id = excluded.profile_id,
           profile_json = excluded.profile_json,
           updated_at = excluded.updated_at`,
      )
      .run(roomId, profile.profileId, JSON.stringify(profile), updatedAt);
  }

  loadAllDynamicProfiles(): Array<{ roomId: string; profile: AgentProfileConfig }> {
    const rows = this.db
      .prepare('SELECT room_id, profile_json FROM dynamic_profiles ORDER BY room_id ASC')
      .all() as Array<{ room_id: string; profile_json: string }>;
    return rows.map((r) => ({
      roomId: r.room_id,
      profile: JSON.parse(r.profile_json) as AgentProfileConfig,
    }));
  }

  loadAllFloors(): PersistedFloorRow[] {
    const rows = this.db
      .prepare('SELECT floor_key, cwd, label, updated_at FROM floors ORDER BY rowid ASC')
      .all() as Array<{ floor_key: string; cwd: string; label: string; updated_at: string }>;
    return rows.map((r) => ({
      floorKey: r.floor_key,
      cwd: r.cwd,
      label: r.label,
      updatedAt: r.updated_at,
    }));
  }

  upsertFloor(
    floorKey: string,
    cwd: string,
    label: string,
    updatedAt: string = new Date().toISOString(),
  ): void {
    this.db
      .prepare(
        `INSERT INTO floors (floor_key, cwd, label, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(floor_key) DO UPDATE SET
           cwd = excluded.cwd,
           label = excluded.label,
           updated_at = excluded.updated_at`,
      )
      .run(floorKey, cwd, label, updatedAt);
  }

  deleteFloor(floorKey: string): boolean {
    const res = this.db.prepare('DELETE FROM floors WHERE floor_key = ?').run(floorKey);
    return Number(res.changes ?? 0) > 0;
  }

  getSetting<T>(key: string, fallback: T): T {
    const row = this.db
      .prepare('SELECT value_json FROM app_settings WHERE key = ?')
      .get(key) as { value_json?: string } | undefined;
    if (!row?.value_json) return fallback;
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return fallback;
    }
  }

  setSetting(
    key: string,
    value: unknown,
    updatedAt: string = new Date().toISOString(),
  ): void {
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), updatedAt);
  }

  insertRun(run: {
    runId: string;
    roomId: string;
    adapter: string;
    profileId: string;
    pid: number | null;
    status: string;
    startedAt: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO runs (run_id, room_id, adapter, profile_id, pid, status, exit_code, started_at, ended_at, reason)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL)`,
      )
      .run(
        run.runId,
        run.roomId,
        run.adapter,
        run.profileId,
        run.pid,
        run.status,
        run.startedAt,
      );
  }

  updateRun(params: {
    runId: string;
    pid?: number | null;
    status?: string;
    exitCode?: number | null;
    endedAt?: string | null;
    reason?: string | null;
  }): void {
    const existing = this.getRun(params.runId);
    if (!existing) return;
    this.db
      .prepare(
        `UPDATE runs
         SET pid = ?, status = ?, exit_code = ?, ended_at = ?, reason = ?
         WHERE run_id = ?`,
      )
      .run(
        params.pid !== undefined ? params.pid : existing.pid,
        params.status ?? existing.status,
        params.exitCode !== undefined ? params.exitCode : existing.exitCode,
        params.endedAt !== undefined ? params.endedAt : existing.endedAt,
        params.reason !== undefined ? params.reason : existing.reason,
        params.runId,
      );
  }

  getRun(runId: string): PersistedRunRow | null {
    const row = this.db
      .prepare(
        `SELECT run_id, room_id, adapter, profile_id, pid, status, exit_code, started_at, ended_at, reason
         FROM runs WHERE run_id = ?`,
      )
      .get(runId) as
      | {
          run_id: string;
          room_id: string;
          adapter: string;
          profile_id: string;
          pid: number | null;
          status: string;
          exit_code: number | null;
          started_at: string;
          ended_at: string | null;
          reason: string | null;
        }
      | undefined;
    if (!row) return null;
    return {
      runId: row.run_id,
      roomId: row.room_id,
      adapter: row.adapter,
      profileId: row.profile_id,
      pid: row.pid,
      status: row.status,
      exitCode: row.exit_code,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      reason: row.reason,
    };
  }

  recordTransition(record: StateTransitionRecord): void {
    this.db
      .prepare(
        `INSERT INTO transitions (room_id, run_id, from_status, to_status, reason, source, version, timestamp)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.roomId,
        record.runId,
        record.fromStatus,
        record.toStatus,
        record.reason,
        record.source,
        record.version,
        record.timestamp,
      );
  }

  getTransitions(roomId: string, limit = 100): PersistedTransitionRow[] {
    const rows = this.db
      .prepare(
        `SELECT id, room_id, run_id, from_status, to_status, reason, source, version, timestamp
         FROM transitions WHERE room_id = ? ORDER BY id ASC LIMIT ?`,
      )
      .all(roomId, limit) as Array<{
      id: number;
      room_id: string;
      run_id: string | null;
      from_status: string;
      to_status: string;
      reason: string;
      source: string;
      version: number;
      timestamp: string;
    }>;

    return rows.map((r) => ({
      id: r.id,
      roomId: r.room_id,
      runId: r.run_id,
      fromStatus: r.from_status,
      toStatus: r.to_status,
      reason: r.reason,
      source: r.source,
      version: r.version,
      timestamp: r.timestamp,
    }));
  }

  saveCommandReceipt(receipt: CommandReceiptRow, maxReceipts = 1000): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO command_receipts
         (request_id, client_id, command_type, room_id, ok, code, message, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        receipt.requestId,
        receipt.clientId,
        receipt.commandType,
        receipt.roomId,
        receipt.ok ? 1 : 0,
        receipt.code,
        receipt.message,
        receipt.createdAt,
      );

    // Keep command_receipts table bounded
    this.db
      .prepare(
        `DELETE FROM command_receipts
         WHERE rowid NOT IN (
           SELECT rowid FROM command_receipts ORDER BY created_at DESC LIMIT ?
         )`,
      )
      .run(maxReceipts);
  }

  getCommandReceipt(
    clientId: string,
    requestId: string,
  ): CommandReceiptRow | null {
    const row = this.db
      .prepare(
        `SELECT request_id, client_id, command_type, room_id, ok, code, message, created_at
         FROM command_receipts WHERE client_id = ? AND request_id = ?`,
      )
      .get(clientId, requestId) as
      | {
          request_id: string;
          client_id: string;
          command_type: string;
          room_id: string | null;
          ok: number;
          code: string;
          message: string;
          created_at: string;
        }
      | undefined;
    if (!row) return null;
    return {
      requestId: row.request_id,
      clientId: row.client_id,
      commandType: row.command_type,
      roomId: row.room_id,
      ok: row.ok === 1,
      code: row.code,
      message: row.message,
      createdAt: row.created_at,
    };
  }

  upsertMission(params: {
    missionId: string;
    profile: string;
    state: MissionState;
    version: number;
    createdAt: string;
    updatedAt: string;
    tasks: MissionTaskSummary[];
  }): void {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      this.db
        .prepare(
          `INSERT INTO missions (mission_id, profile, state, version, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(mission_id) DO UPDATE SET
             profile = excluded.profile,
             state = excluded.state,
             version = excluded.version,
             updated_at = excluded.updated_at`,
        )
        .run(
          params.missionId,
          params.profile,
          params.state,
          params.version,
          params.createdAt,
          params.updatedAt,
        );

      const upsertTask = this.db.prepare(
        `INSERT INTO mission_tasks (
           mission_id, task_id, name, status, room_id, depends_on_json, attempts, exit_code, gate_passed, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(mission_id, task_id) DO UPDATE SET
           name = excluded.name,
           status = excluded.status,
           room_id = excluded.room_id,
           depends_on_json = excluded.depends_on_json,
           attempts = excluded.attempts,
           exit_code = excluded.exit_code,
           gate_passed = excluded.gate_passed,
           updated_at = excluded.updated_at`,
      );

      for (const task of params.tasks) {
        upsertTask.run(
          params.missionId,
          task.id,
          task.name,
          task.status,
          task.roomId,
          JSON.stringify(task.dependsOn),
          task.attempts,
          task.exitCode,
          task.gatePassed === null ? null : task.gatePassed ? 1 : 0,
          params.updatedAt,
        );
      }

      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  getMission(missionId: string): PersistedMissionRow | null {
    const row = this.db
      .prepare(
        `SELECT mission_id, profile, state, version, created_at, updated_at
         FROM missions WHERE mission_id = ?`,
      )
      .get(missionId) as
      | {
          mission_id: string;
          profile: string;
          state: MissionState;
          version: number;
          created_at: string;
          updated_at: string;
        }
      | undefined;

    if (!row) return null;

    const taskRows = this.db
      .prepare(
        `SELECT task_id, name, status, room_id, depends_on_json, attempts, exit_code, gate_passed
         FROM mission_tasks WHERE mission_id = ? ORDER BY task_id ASC`,
      )
      .all(missionId) as Array<{
      task_id: string;
      name: string;
      status: TaskStatus;
      room_id: string | null;
      depends_on_json: string;
      attempts: number;
      exit_code: number | null;
      gate_passed: number | null;
    }>;

    return {
      missionId: row.mission_id,
      profile: row.profile,
      state: row.state,
      version: row.version,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      tasks: taskRows.map((t) => ({
        id: t.task_id,
        name: t.name,
        status: t.status,
        roomId: t.room_id,
        dependsOn: JSON.parse(t.depends_on_json) as string[],
        attempts: t.attempts,
        exitCode: t.exit_code,
        gatePassed: t.gate_passed === null ? null : t.gate_passed === 1,
      })),
    };
  }

  listMissions(limit = 50): PersistedMissionRow[] {
    const rows = this.db
      .prepare(
        `SELECT mission_id FROM missions ORDER BY created_at DESC LIMIT ?`,
      )
      .all(limit) as Array<{ mission_id: string }>;
    const results: PersistedMissionRow[] = [];
    for (const r of rows) {
      const m = this.getMission(r.mission_id);
      if (m) results.push(m);
    }
    return results;
  }

  /**
   * Boot recovery per docs/ARCHITECTURE.md & docs/PROTOCOL.md:
   * - Never reattach or trust legacy PIDs from a previous engine instance.
   * - Mark all previously live-looking runs (STARTING/RUNNING) as INTERRUPTED.
   * - Mark any persisted rooms with active process/room states as CLOSED / task INTERRUPTED / pid=null.
   * - Mark any previously PENDING/RUNNING missions and active mission_tasks as INTERRUPTED; never auto-restart.
   */
  recoverStaleRunsOnBoot(nowIso: string = new Date().toISOString()): BootRecoveryResult {
    const interruptedRooms: string[] = [];
    const interruptedMissions: string[] = [];
    let interruptedRuns = 0;

    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const staleRuns = this.db
        .prepare(
          `SELECT run_id FROM runs WHERE status IN ('STARTING', 'RUNNING')`,
        )
        .all() as Array<{ run_id: string }>;

      interruptedRuns = staleRuns.length;

      this.db
        .prepare(
          `UPDATE runs
           SET status = 'INTERRUPTED', pid = NULL, ended_at = ?, reason = 'engine-restart-interrupted'
           WHERE status IN ('STARTING', 'RUNNING')`,
        )
        .run(nowIso);

      const staleMissions = this.db
        .prepare(
          `SELECT mission_id FROM missions WHERE state IN ('PENDING', 'RUNNING')`,
        )
        .all() as Array<{ mission_id: string }>;

      for (const m of staleMissions) {
        interruptedMissions.push(m.mission_id);
      }

      if (staleMissions.length > 0) {
        this.db
          .prepare(
            `UPDATE missions
             SET state = 'INTERRUPTED', version = version + 1, updated_at = ?
             WHERE state IN ('PENDING', 'RUNNING')`,
          )
          .run(nowIso);

        this.db
          .prepare(
            `UPDATE mission_tasks
             SET status = 'INTERRUPTED', updated_at = ?
             WHERE mission_id IN (SELECT mission_id FROM missions WHERE state = 'INTERRUPTED')
               AND status IN ('QUEUED', 'RUNNING', 'WAITING_INPUT')`,
          )
          .run(nowIso);
      }

      const rooms = this.loadAllRooms();
      for (const room of rooms) {
        const isLiveLooking =
          room.process.status === 'STARTING' ||
          room.process.status === 'RUNNING' ||
          room.process.pid !== null ||
          room.status === 'STARTING' ||
          room.status === 'IDLE' ||
          room.status === 'WORKING' ||
          room.status === 'WAITING_INPUT' ||
          room.status === 'STALLED';

        if (!isLiveLooking) continue;

        const prevStatus = room.status;
        const nextVersion = room.version + 1;
        const recovered: RoomState = {
          ...room,
          version: nextVersion,
          status: 'CLOSED',
          statusReason: 'engine-restart-interrupted',
          process: {
            ...room.process,
            pid: null,
            status: 'STOPPED',
          },
          task: {
            ...room.task,
            status:
              room.task.status === 'RUNNING' ||
              room.task.status === 'WAITING_INPUT' ||
              room.task.status === 'QUEUED'
                ? 'INTERRUPTED'
                : room.task.status,
          },
          activity: {
            ...room.activity,
            stallSuspected: false,
          },
          pendingInput: null,
        };

        this.upsertRoom(recovered, nowIso);
        this.db
          .prepare(
            `INSERT INTO transitions (room_id, run_id, from_status, to_status, reason, source, version, timestamp)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            recovered.roomId,
            recovered.runId,
            prevStatus,
            recovered.status,
            'engine-restart-interrupted',
            'engine:boot-recovery',
            nextVersion,
            nowIso,
          );
        interruptedRooms.push(recovered.roomId);
      }

      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }

    return { interruptedRuns, interruptedRooms, interruptedMissions };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
