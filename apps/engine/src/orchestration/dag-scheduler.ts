/**
 * Deterministic Zero-Token DAG Task Scheduler for Spatial Office.
 *
 * Control Plane invariant: NEVER calls, embeds, prompts, or pays any LLM.
 * Schedules tasks strictly from declarative config, dependency graph, exit codes,
 * allowlisted acceptance gate commands (shell: false), canonical workspace locks,
 * bounded concurrency (<= 3), bounded retries/timeouts, and Linux ResourceGuard.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  MissionState,
  MissionTaskSummary,
  RoomState,
  TaskStatus,
} from '@spatial-office/protocol';
import { buildSanitizedEnv } from '@spatial-office/agent-sdk';
import type { EngineCore } from '../engine.js';
import { validateAllowedCwd } from '../process/pty-manager.js';
import type { ResourceDecision, ResourceGuard } from './resource-guard.js';

export const HARD_MAX_CONCURRENCY = 3;
export const HARD_MAX_RETRIES = 3;
export const DEFAULT_TASK_TIMEOUT_MS = 30_000;
export const DEFAULT_GATE_TIMEOUT_MS = 15_000;
export const DEFAULT_RETRY_BACKOFF_MS = 150;
const MAX_GATE_OUTPUT_BYTES = 8192;

export interface AcceptanceGateSpec {
  /** Must resolve to an explicitly allowlisted executable (no shell interpolation). */
  executable: string;
  args: string[];
  timeoutMs?: number;
}

export interface MissionTaskSpec {
  id: string;
  name: string;
  profileId: string;
  workspace: string;
  dependsOn: string[];
  priority?: number;
  maxRetries?: number;
  retryBackoffMs?: number;
  timeoutMs?: number;
  acceptanceGate?: AcceptanceGateSpec;
  roomId?: string;
}

export interface MissionSpec {
  missionProfile: string;
  name: string;
  maxConcurrency?: number;
  tasks: MissionTaskSpec[];
}

export interface GateEvidence {
  executed: boolean;
  executable: string;
  args: string[];
  cwd: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  passed: boolean;
  executedAt: string;
}

export interface MissionTaskDetail extends MissionTaskSummary {
  profileId: string;
  canonicalWorkspace: string;
  priority: number;
  maxRetries: number;
  startedAt: string | null;
  endedAt: string | null;
  error: string | null;
  gateEvidence: GateEvidence | null;
}

export interface MissionSnapshot {
  missionId: string;
  profile: string;
  name: string;
  version: number;
  state: MissionState;
  createdAt: string;
  updatedAt: string;
  tasks: MissionTaskSummary[];
  taskDetails: MissionTaskDetail[];
  executionOrder: string[];
  lastResourceDecision: ResourceDecision | null;
}

export interface DagValidationResult {
  ok: boolean;
  errors: string[];
  topologicalOrder: string[];
  canonicalWorkspaces: Map<string, string>;
}

export interface MissionSchedulerListener {
  onMissionPatch?: (snapshot: MissionSnapshot) => void;
}

export interface MissionSchedulerOptions {
  engine: EngineCore;
  resourceGuard: ResourceGuard;
  allowedWorkspaceRoots: string[];
  allowedGateExecutables?: string[];
  pollIntervalMs?: number;
}

interface InternalTaskRuntime {
  spec: MissionTaskSpec;
  canonicalWorkspace: string;
  priority: number;
  maxRetries: number;
  retryBackoffMs: number;
  timeoutMs: number;
  status: TaskStatus;
  roomId: string | null;
  runId: string | null;
  attempts: number;
  exitCode: number | null;
  gatePassed: boolean | null;
  gateEvidence: GateEvidence | null;
  startedAt: string | null;
  endedAt: string | null;
  error: string | null;
  retryNotBeforeMs: number;
  timeoutTimer: NodeJS.Timeout | null;
  handlingCompletion: boolean;
}

interface InternalMissionRuntime {
  missionId: string;
  profile: string;
  name: string;
  maxConcurrency: number;
  state: MissionState;
  version: number;
  createdAt: string;
  updatedAt: string;
  tasks: Map<string, InternalTaskRuntime>;
  dependents: Map<string, string[]>;
  executionOrder: string[];
  activeWorkspaces: Map<string, string>;
  lastResourceDecision: ResourceDecision | null;
  pollTimer: NodeJS.Timeout | null;
  doneResolvers: Array<(snapshot: MissionSnapshot) => void>;
}

export function defaultAllowedGateExecutables(): string[] {
  const candidates = [
    process.execPath,
    '/usr/bin/node',
    '/bin/true',
    '/usr/bin/true',
    '/bin/false',
    '/usr/bin/false',
    '/usr/bin/test',
    '/bin/test',
  ];
  const resolved = new Set<string>();
  for (const c of candidates) {
    resolved.add(c);
    try {
      if (fs.existsSync(c)) {
        resolved.add(fs.realpathSync(c));
      }
    } catch {
      // ignore missing host path
    }
  }
  return Array.from(resolved);
}

function isGateExecutableAllowed(
  executable: string,
  allowlist: ReadonlySet<string>,
): boolean {
  if (!executable || executable.includes('\0')) return false;
  if (allowlist.has(executable)) return true;
  try {
    if (fs.existsSync(executable)) {
      const real = fs.realpathSync(executable);
      if (allowlist.has(real)) return true;
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Validate a declarative MissionSpec for:
 * - unique task IDs
 * - existing dependencies & zero cycles (Kahn topological sort)
 * - explicit allowlisted profiles & safe canonical workspaces
 * - bounded concurrency (1..3) and retry limits (0..3)
 * - allowlisted acceptance gate executables (no shell interpolation)
 */
export function validateMissionSpec(
  spec: MissionSpec,
  options: {
    allowedWorkspaceRoots: readonly string[];
    allowedGateExecutables: ReadonlySet<string>;
    hasProfile?: (profileId: string) => boolean;
  },
): DagValidationResult {
  const errors: string[] = [];
  const canonicalWorkspaces = new Map<string, string>();

  if (!spec.missionProfile || spec.missionProfile.length > 128) {
    errors.push('missionProfile must be 1..128 characters');
  }
  if (!spec.name || spec.name.length > 128) {
    errors.push('mission name must be 1..128 characters');
  }

  const maxConcurrency = spec.maxConcurrency ?? HARD_MAX_CONCURRENCY;
  if (
    !Number.isInteger(maxConcurrency) ||
    maxConcurrency < 1 ||
    maxConcurrency > HARD_MAX_CONCURRENCY
  ) {
    errors.push(`maxConcurrency must be an integer in 1..${HARD_MAX_CONCURRENCY}`);
  }

  if (!Array.isArray(spec.tasks) || spec.tasks.length === 0) {
    errors.push('Mission must contain at least one task');
    return { ok: false, errors, topologicalOrder: [], canonicalWorkspaces };
  }

  const taskMap = new Map<string, MissionTaskSpec>();
  for (const task of spec.tasks) {
    if (!task.id || task.id.length > 128) {
      errors.push(`Invalid task id: ${String(task.id)}`);
      continue;
    }
    if (taskMap.has(task.id)) {
      errors.push(`Duplicate task id: ${task.id}`);
      continue;
    }
    taskMap.set(task.id, task);

    if (!task.name || task.name.length > 128) {
      errors.push(`Task ${task.id}: invalid name`);
    }
    if (!task.profileId || task.profileId.length > 128) {
      errors.push(`Task ${task.id}: explicit profileId is required`);
    } else if (options.hasProfile && !options.hasProfile(task.profileId)) {
      errors.push(`Task ${task.id}: unknown or unregistered profileId "${task.profileId}"`);
    }

    const maxRetries = task.maxRetries ?? 1;
    if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > HARD_MAX_RETRIES) {
      errors.push(`Task ${task.id}: maxRetries must be 0..${HARD_MAX_RETRIES}`);
    }

    const timeoutMs = task.timeoutMs ?? DEFAULT_TASK_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 100 || timeoutMs > 3_600_000) {
      errors.push(`Task ${task.id}: timeoutMs out of bounds (100..3600000)`);
    }

    try {
      const safeCwd = validateAllowedCwd(task.workspace, options.allowedWorkspaceRoots);
      canonicalWorkspaces.set(task.id, safeCwd);
    } catch (err) {
      errors.push(
        `Task ${task.id}: ${err instanceof Error ? err.message : 'invalid workspace'}`,
      );
    }

    if (task.acceptanceGate) {
      const gate = task.acceptanceGate;
      if (!isGateExecutableAllowed(gate.executable, options.allowedGateExecutables)) {
        errors.push(
          `Task ${task.id}: acceptanceGate executable not allowlisted (${gate.executable})`,
        );
      }
      if (!Array.isArray(gate.args) || gate.args.some((a) => typeof a !== 'string')) {
        errors.push(`Task ${task.id}: acceptanceGate.args must be string[]`);
      }
      if (
        gate.timeoutMs !== undefined &&
        (!Number.isFinite(gate.timeoutMs) || gate.timeoutMs < 100 || gate.timeoutMs > 300_000)
      ) {
        errors.push(`Task ${task.id}: acceptanceGate.timeoutMs out of bounds`);
      }
    }
  }

  // Dependency existence + cycle check (Kahn's algorithm)
  const inDegree = new Map<string, number>();
  const adjacency = new Map<string, string[]>();
  for (const id of taskMap.keys()) {
    inDegree.set(id, 0);
    adjacency.set(id, []);
  }

  for (const task of taskMap.values()) {
    const seenDeps = new Set<string>();
    for (const depId of task.dependsOn ?? []) {
      if (depId === task.id) {
        errors.push(`Task ${task.id}: self-dependency cycle`);
        continue;
      }
      if (!taskMap.has(depId)) {
        errors.push(`Task ${task.id}: missing dependency "${depId}"`);
        continue;
      }
      if (seenDeps.has(depId)) continue;
      seenDeps.add(depId);
      adjacency.get(depId)!.push(task.id);
      inDegree.set(task.id, (inDegree.get(task.id) ?? 0) + 1);
    }
  }

  const ready: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) ready.push(id);
  }
  const sortReady = (ids: string[]) =>
    ids.sort((a, b) => {
      const pa = taskMap.get(a)?.priority ?? 0;
      const pb = taskMap.get(b)?.priority ?? 0;
      if (pb !== pa) return pb - pa;
      return a.localeCompare(b);
    });
  sortReady(ready);

  const topologicalOrder: string[] = [];
  while (ready.length > 0) {
    const current = ready.shift()!;
    topologicalOrder.push(current);
    for (const next of adjacency.get(current) ?? []) {
      const deg = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, deg);
      if (deg === 0) {
        ready.push(next);
        sortReady(ready);
      }
    }
  }

  if (topologicalOrder.length !== taskMap.size) {
    const cycleNodes = Array.from(inDegree.entries())
      .filter(([, deg]) => deg > 0)
      .map(([id]) => id)
      .sort();
    errors.push(`Dependency cycle detected involving tasks: ${cycleNodes.join(', ')}`);
  }

  return {
    ok: errors.length === 0,
    errors,
    topologicalOrder,
    canonicalWorkspaces,
  };
}

/**
 * Execute an allowlisted acceptance gate command (shell: false) in canonical cwd.
 * Fails closed on spawn error, timeout, or non-zero exit code.
 */
async function runAcceptanceGate(
  gate: AcceptanceGateSpec,
  cwd: string,
  allowlist: ReadonlySet<string>,
): Promise<GateEvidence> {
  const executedAt = new Date().toISOString();
  const t0 = Date.now();
  const timeoutMs = gate.timeoutMs ?? DEFAULT_GATE_TIMEOUT_MS;

  if (!isGateExecutableAllowed(gate.executable, allowlist)) {
    return {
      executed: false,
      executable: gate.executable,
      args: [...gate.args],
      cwd,
      exitCode: null,
      timedOut: false,
      durationMs: 0,
      stdout: '',
      stderr: 'Gate executable rejected by allowlist (fail-closed)',
      passed: false,
      executedAt,
    };
  }

  return new Promise<GateEvidence>((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const child = spawn(gate.executable, gate.args, {
      cwd,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: buildSanitizedEnv(process.env),
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 300).unref();
    }, timeoutMs);
    timer.unref();

    const appendBounded = (buf: string, chunk: Buffer): string => {
      if (buf.length >= MAX_GATE_OUTPUT_BYTES) return buf;
      const next = buf + chunk.toString('utf8');
      return next.length > MAX_GATE_OUTPUT_BYTES
        ? next.slice(0, MAX_GATE_OUTPUT_BYTES)
        : next;
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = appendBounded(stdout, chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = appendBounded(stderr, chunk);
    });

    const finish = (exitCode: number | null, errText?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (errText) {
        stderr = stderr ? `${stderr}\n${errText}` : errText;
      }
      const passed = !timedOut && exitCode === 0;
      resolve({
        executed: true,
        executable: gate.executable,
        args: [...gate.args],
        cwd,
        exitCode,
        timedOut,
        durationMs: Date.now() - t0,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        passed,
        executedAt,
      });
    };

    child.on('error', (err) => {
      finish(null, `spawn-error: ${err.message}`);
    });

    child.on('close', (code) => {
      finish(typeof code === 'number' ? code : null);
    });
  });
}

export class DagScheduler {
  private readonly engine: EngineCore;
  private readonly resourceGuard: ResourceGuard;
  private readonly allowedWorkspaceRoots: string[];
  private readonly allowedGateExecutables: Set<string>;
  private readonly pollIntervalMs: number;
  private readonly missionProfiles = new Map<string, MissionSpec>();
  private readonly missions = new Map<string, InternalMissionRuntime>();
  private readonly listeners = new Set<MissionSchedulerListener>();
  private readonly removeEngineListener: () => void;
  private manualPause = false;
  private missionCounter = 0;

  constructor(options: MissionSchedulerOptions) {
    this.engine = options.engine;
    this.resourceGuard = options.resourceGuard;
    this.allowedWorkspaceRoots = [...options.allowedWorkspaceRoots];
    this.allowedGateExecutables = new Set(
      options.allowedGateExecutables ?? defaultAllowedGateExecutables(),
    );
    this.pollIntervalMs = options.pollIntervalMs ?? 200;

    this.removeEngineListener = this.engine.addListener({
      onRoomTransition: (_record, state) => {
        this.handleEngineRoomState(state);
      },
    });
  }

  registerMissionProfile(spec: MissionSpec): void {
    this.missionProfiles.set(spec.missionProfile, structuredClone(spec));
  }

  listMissionProfiles(): string[] {
    return Array.from(this.missionProfiles.keys()).sort();
  }

  getResourceGuard(): ResourceGuard {
    return this.resourceGuard;
  }

  setManualPause(paused: boolean): void {
    this.manualPause = paused;
    if (!paused) {
      for (const m of this.missions.values()) {
        if (m.state === 'RUNNING') {
          void this.scheduleTick(m);
        }
      }
    }
  }

  addListener(listener: MissionSchedulerListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getMission(missionId: string): MissionSnapshot | null {
    const active = this.missions.get(missionId);
    if (active) {
      return this.buildSnapshot(active);
    }
    const persisted = this.engine.db.getMission(missionId);
    if (!persisted) return null;
    return {
      missionId: persisted.missionId,
      profile: persisted.profile,
      name: persisted.profile,
      version: persisted.version,
      state: persisted.state,
      createdAt: persisted.createdAt,
      updatedAt: persisted.updatedAt,
      tasks: persisted.tasks,
      taskDetails: persisted.tasks.map((t) => ({
        ...t,
        profileId: 'persisted',
        canonicalWorkspace: '',
        priority: 0,
        maxRetries: 0,
        startedAt: null,
        endedAt: null,
        error: null,
        gateEvidence: null,
      })),
      executionOrder: [],
      lastResourceDecision: null,
    };
  }

  listMissions(): MissionSnapshot[] {
    const byId = new Map<string, MissionSnapshot>();
    for (const persisted of this.engine.db.listMissions()) {
      byId.set(persisted.missionId, {
        missionId: persisted.missionId,
        profile: persisted.profile,
        name: persisted.profile,
        version: persisted.version,
        state: persisted.state,
        createdAt: persisted.createdAt,
        updatedAt: persisted.updatedAt,
        tasks: persisted.tasks,
        taskDetails: persisted.tasks.map((t) => ({
          ...t,
          profileId: 'persisted',
          canonicalWorkspace: '',
          priority: 0,
          maxRetries: 0,
          startedAt: null,
          endedAt: null,
          error: null,
          gateEvidence: null,
        })),
        executionOrder: [],
        lastResourceDecision: null,
      });
    }
    for (const m of this.missions.values()) {
      byId.set(m.missionId, this.buildSnapshot(m));
    }
    return Array.from(byId.values()).sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    );
  }

  async startMissionProfile(missionProfile: string): Promise<{
    ok: boolean;
    code: 'OK' | 'INVALID_SCHEMA' | 'UNAUTHORIZED' | 'RATE_LIMITED';
    message: string;
    mission?: MissionSnapshot;
  }> {
    const spec = this.missionProfiles.get(missionProfile);
    if (!spec) {
      return {
        ok: false,
        code: 'INVALID_SCHEMA',
        message: `Unknown or unallowlisted missionProfile: ${missionProfile}`,
      };
    }
    return this.startMissionSpec(spec);
  }

  async startMissionSpec(spec: MissionSpec): Promise<{
    ok: boolean;
    code: 'OK' | 'INVALID_SCHEMA' | 'UNAUTHORIZED' | 'RATE_LIMITED';
    message: string;
    mission?: MissionSnapshot;
  }> {
    const validation = validateMissionSpec(spec, {
      allowedWorkspaceRoots: this.allowedWorkspaceRoots,
      allowedGateExecutables: this.allowedGateExecutables,
    });
    if (!validation.ok) {
      return {
        ok: false,
        code: 'INVALID_SCHEMA',
        message: `Invalid mission DAG: ${validation.errors.join('; ')}`,
      };
    }

    this.missionCounter += 1;
    const missionId = `mission-${crypto.randomUUID().slice(0, 6)}-${String(this.missionCounter).padStart(3, '0')}`;
    const nowIso = new Date().toISOString();

    const tasks = new Map<string, InternalTaskRuntime>();
    const dependents = new Map<string, string[]>();
    for (const t of spec.tasks) {
      dependents.set(t.id, []);
    }
    for (const t of spec.tasks) {
      for (const dep of t.dependsOn) {
        dependents.get(dep)?.push(t.id);
      }
      tasks.set(t.id, {
        spec: structuredClone(t),
        canonicalWorkspace: validation.canonicalWorkspaces.get(t.id)!,
        priority: t.priority ?? 0,
        maxRetries: t.maxRetries ?? 1,
        retryBackoffMs: t.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS,
        timeoutMs: t.timeoutMs ?? DEFAULT_TASK_TIMEOUT_MS,
        status: 'QUEUED',
        roomId: t.roomId ?? null,
        runId: null,
        attempts: 0,
        exitCode: null,
        gatePassed: null,
        gateEvidence: null,
        startedAt: null,
        endedAt: null,
        error: null,
        retryNotBeforeMs: 0,
        timeoutTimer: null,
        handlingCompletion: false,
      });
    }

    const runtime: InternalMissionRuntime = {
      missionId,
      profile: spec.missionProfile,
      name: spec.name,
      maxConcurrency: Math.min(
        spec.maxConcurrency ?? HARD_MAX_CONCURRENCY,
        HARD_MAX_CONCURRENCY,
      ),
      state: 'RUNNING',
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
      tasks,
      dependents,
      executionOrder: [],
      activeWorkspaces: new Map(),
      lastResourceDecision: null,
      pollTimer: null,
      doneResolvers: [],
    };

    this.missions.set(missionId, runtime);
    this.persistAndEmit(runtime);
    await this.scheduleTick(runtime);

    return {
      ok: true,
      code: 'OK',
      message: `Started mission ${missionId} (${spec.missionProfile})`,
      mission: this.buildSnapshot(runtime),
    };
  }

  waitForMission(missionId: string, timeoutMs = 60_000): Promise<MissionSnapshot> {
    const m = this.missions.get(missionId);
    if (!m) {
      return Promise.reject(new Error(`Unknown mission: ${missionId}`));
    }
    if (m.state !== 'PENDING' && m.state !== 'RUNNING') {
      return Promise.resolve(this.buildSnapshot(m));
    }
    return new Promise<MissionSnapshot>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for mission ${missionId} (${m.state})`));
      }, timeoutMs);
      timer.unref();
      m.doneResolvers.push((snap) => {
        clearTimeout(timer);
        resolve(snap);
      });
    });
  }

  async cancelMission(missionId: string): Promise<{
    ok: boolean;
    message: string;
    mission?: MissionSnapshot;
  }> {
    const m = this.missions.get(missionId);
    if (!m) {
      return { ok: false, message: `Unknown mission: ${missionId}` };
    }
    if (m.state !== 'PENDING' && m.state !== 'RUNNING') {
      return {
        ok: true,
        message: `Mission ${missionId} already in terminal state ${m.state}`,
        mission: this.buildSnapshot(m),
      };
    }

    this.clearPollTimer(m);
    const nowIso = new Date().toISOString();
    const stopPromises: Promise<unknown>[] = [];

    for (const task of m.tasks.values()) {
      this.clearTaskTimeout(task);
      if (task.status === 'RUNNING' || task.status === 'WAITING_INPUT') {
        task.status = 'CANCELLED';
        task.endedAt = nowIso;
        task.error = 'mission-cancelled';
        if (task.roomId && task.runId) {
          stopPromises.push(
            this.engine.stopRoom({ roomId: task.roomId, runId: task.runId }).catch(() => {}),
          );
        }
        m.activeWorkspaces.delete(task.canonicalWorkspace);
      } else if (task.status === 'QUEUED') {
        task.status = 'CANCELLED';
        task.endedAt = nowIso;
        task.error = 'mission-cancelled';
      }
    }

    await Promise.all(stopPromises);
    m.state = 'CANCELLED';
    m.updatedAt = new Date().toISOString();
    m.version += 1;
    this.persistAndEmit(m);
    this.resolveWaiters(m);

    return {
      ok: true,
      message: `Cancelled mission ${missionId}`,
      mission: this.buildSnapshot(m),
    };
  }

  async shutdown(): Promise<void> {
    this.removeEngineListener();
    for (const m of this.missions.values()) {
      this.clearPollTimer(m);
      for (const task of m.tasks.values()) {
        this.clearTaskTimeout(task);
      }
    }
  }

  private clearPollTimer(m: InternalMissionRuntime): void {
    if (m.pollTimer) {
      clearTimeout(m.pollTimer);
      m.pollTimer = null;
    }
  }

  private clearTaskTimeout(task: InternalTaskRuntime): void {
    if (task.timeoutTimer) {
      clearTimeout(task.timeoutTimer);
      task.timeoutTimer = null;
    }
  }

  private ensurePollScheduled(m: InternalMissionRuntime, delayMs = this.pollIntervalMs): void {
    if (m.state !== 'RUNNING' || m.pollTimer) return;
    m.pollTimer = setTimeout(() => {
      m.pollTimer = null;
      void this.scheduleTick(m);
    }, delayMs);
    m.pollTimer.unref();
  }

  private isTaskTerminal(status: TaskStatus): boolean {
    return (
      status === 'COMPLETED' ||
      status === 'FAILED' ||
      status === 'CANCELLED' ||
      status === 'INTERRUPTED'
    );
  }

  private async scheduleTick(m: InternalMissionRuntime): Promise<void> {
    if (m.state !== 'RUNNING') return;

    // 1. Check if all tasks are terminal
    let activeCount = 0;
    let queuedCount = 0;
    let failedCount = 0;
    for (const t of m.tasks.values()) {
      if (t.status === 'RUNNING' || t.status === 'WAITING_INPUT') {
        activeCount += 1;
      } else if (t.status === 'QUEUED') {
        queuedCount += 1;
      } else if (t.status === 'FAILED') {
        failedCount += 1;
      }
    }

    if (activeCount === 0 && queuedCount === 0) {
      this.clearPollTimer(m);
      m.state = failedCount > 0 ? 'FAILED' : 'COMPLETED';
      m.updatedAt = new Date().toISOString();
      m.version += 1;
      this.persistAndEmit(m);
      this.resolveWaiters(m);
      return;
    }

    if (queuedCount === 0) {
      return;
    }

    // 2. Evaluate Resource Guard (fail-closed under pressure)
    const resourceDecision = this.resourceGuard.evaluate(this.manualPause);
    m.lastResourceDecision = resourceDecision;

    const effectiveCap = Math.min(
      m.maxConcurrency,
      resourceDecision.allowedWorkers,
      HARD_MAX_CONCURRENCY,
    );

    if (effectiveCap <= 0) {
      // Resource guard paused new dispatch; retry check after pollIntervalMs
      this.ensurePollScheduled(m, this.pollIntervalMs);
      return;
    }

    if (activeCount >= effectiveCap) {
      return;
    }

    // 3. Find ready tasks in deterministic order (priority DESC, id ASC)
    const nowMs = Date.now();
    let earliestRetryMs: number | null = null;
    const readyTasks: InternalTaskRuntime[] = [];

    for (const task of m.tasks.values()) {
      if (task.status !== 'QUEUED') continue;

      const depsSatisfied = task.spec.dependsOn.every((depId) => {
        const dep = m.tasks.get(depId);
        if (!dep || dep.status !== 'COMPLETED') return false;
        if (dep.spec.acceptanceGate && dep.gatePassed !== true) return false;
        return true;
      });
      if (!depsSatisfied) continue;

      if (task.retryNotBeforeMs > nowMs) {
        if (earliestRetryMs === null || task.retryNotBeforeMs < earliestRetryMs) {
          earliestRetryMs = task.retryNotBeforeMs;
        }
        continue;
      }

      readyTasks.push(task);
    }

    readyTasks.sort((a, b) => {
      if (b.priority !== a.priority) return b.priority - a.priority;
      return a.spec.id.localeCompare(b.spec.id);
    });

    let mutated = false;
    for (const task of readyTasks) {
      if (activeCount >= effectiveCap) break;
      // Canonical workspace lock: at most 1 writer per canonical workspace
      if (m.activeWorkspaces.has(task.canonicalWorkspace)) {
        continue;
      }

      const dispatched = await this.dispatchTask(m, task);
      if (dispatched) {
        activeCount += 1;
        mutated = true;
      }
    }

    if (mutated) {
      m.updatedAt = new Date().toISOString();
      m.version += 1;
      this.persistAndEmit(m);
    }

    if (earliestRetryMs !== null) {
      this.ensurePollScheduled(m, Math.max(25, earliestRetryMs - Date.now()));
    } else if (queuedCount > 0 && activeCount === 0) {
      // Safety poll if tasks couldn't dispatch due to transient engine concurrency cap
      this.ensurePollScheduled(m, this.pollIntervalMs);
    }
  }

  private allocateRoomForTask(m: InternalMissionRuntime, task: InternalTaskRuntime): string {
    if (task.spec.roomId) {
      if (!this.engine.getRoomState(task.spec.roomId)) {
        this.engine.registerRoom({
          roomId: task.spec.roomId,
          agentId: `dag-${task.spec.id}`,
          name: task.spec.name,
          adapter: 'mock',
          position: { x: 0, y: 2 },
        });
      }
      return task.spec.roomId;
    }

    // Dedicated deterministic room per mission task (isolated from interactive demo rooms)
    const roomId = `dag-${m.missionId.slice(-8)}-${task.spec.id}`.slice(0, 128);
    if (!this.engine.getRoomState(roomId)) {
      const idx = Array.from(m.tasks.keys()).indexOf(task.spec.id);
      this.engine.registerRoom({
        roomId,
        agentId: `worker-${task.spec.id}`,
        name: task.spec.name,
        adapter: 'mock',
        position: { x: idx % 4, y: 2 + Math.floor(idx / 4) },
      });
    }
    return roomId;
  }

  private async dispatchTask(
    m: InternalMissionRuntime,
    task: InternalTaskRuntime,
  ): Promise<boolean> {
    const roomId = this.allocateRoomForTask(m, task);
    task.roomId = roomId;
    task.attempts += 1;
    task.status = 'RUNNING';
    task.startedAt = new Date().toISOString();
    task.endedAt = null;
    task.error = null;
    task.exitCode = null;
    task.gatePassed = null;
    task.handlingCompletion = false;
    m.activeWorkspaces.set(task.canonicalWorkspace, task.spec.id);

    const startRes = await this.engine.startRoom({
      roomId,
      profileId: task.spec.profileId,
    });

    if (!startRes.ok || !startRes.room?.runId) {
      m.activeWorkspaces.delete(task.canonicalWorkspace);
      if (startRes.code === 'RATE_LIMITED') {
        // Engine-wide concurrency cap hit (e.g. demo rooms running); revert attempt and retry later
        task.attempts -= 1;
        task.status = 'QUEUED';
        task.startedAt = null;
        return false;
      }
      await this.handleTaskFailure(
        m,
        task,
        null,
        `dispatch-failed (${startRes.code}): ${startRes.message}`,
      );
      return false;
    }

    task.runId = startRes.room.runId;
    if (!m.executionOrder.includes(task.spec.id)) {
      m.executionOrder.push(task.spec.id);
    }

    // Bounded task timeout
    this.clearTaskTimeout(task);
    task.timeoutTimer = setTimeout(() => {
      void this.handleTaskTimeout(m, task);
    }, task.timeoutMs);
    task.timeoutTimer.unref();

    // Reconcile immediately in case a fast process transitioned to DONE/ERROR/CLOSED/WAITING_INPUT
    // while engine.startRoom() was awaiting watcher initialization before task.runId was assigned.
    const latestRoom = this.engine.getRoomState(roomId);
    if (
      latestRoom &&
      latestRoom.runId === task.runId &&
      (latestRoom.status === 'DONE' ||
        latestRoom.status === 'ERROR' ||
        latestRoom.status === 'CLOSED' ||
        latestRoom.status === 'WAITING_INPUT')
    ) {
      this.handleEngineRoomState(latestRoom);
    }

    return true;
  }

  private handleEngineRoomState(state: RoomState): void {
    for (const m of this.missions.values()) {
      if (m.state !== 'RUNNING') continue;
      for (const task of m.tasks.values()) {
        if (task.roomId !== state.roomId) continue;
        if (!task.runId || task.runId !== state.runId) continue;
        if (task.handlingCompletion || this.isTaskTerminal(task.status)) continue;

        if (state.status === 'WAITING_INPUT' && task.status !== 'WAITING_INPUT') {
          // Never auto-approve! Reflect WAITING_INPUT honestly.
          task.status = 'WAITING_INPUT';
          m.updatedAt = new Date().toISOString();
          m.version += 1;
          this.persistAndEmit(m);
          return;
        }

        if (state.status === 'WORKING' && task.status === 'WAITING_INPUT') {
          task.status = 'RUNNING';
          m.updatedAt = new Date().toISOString();
          m.version += 1;
          this.persistAndEmit(m);
          return;
        }

        if (state.status === 'DONE') {
          task.handlingCompletion = true;
          void this.handleTaskProcessSuccess(m, task, state.process.exitCode ?? 0);
          return;
        }

        if (state.status === 'ERROR' || state.status === 'CLOSED') {
          task.handlingCompletion = true;
          void this.handleTaskFailure(
            m,
            task,
            state.process.exitCode,
            state.statusReason ?? `room-${state.status.toLowerCase()}`,
          );
          return;
        }
      }
    }
  }

  private async handleTaskProcessSuccess(
    m: InternalMissionRuntime,
    task: InternalTaskRuntime,
    exitCode: number,
  ): Promise<void> {
    this.clearTaskTimeout(task);

    // Stop room cleanly if process stayed alive after DONE
    if (task.roomId && task.runId) {
      await this.engine
        .stopRoom({ roomId: task.roomId, runId: task.runId })
        .catch(() => {});
    }

    if (m.state !== 'RUNNING') {
      m.activeWorkspaces.delete(task.canonicalWorkspace);
      return;
    }

    // Run deterministic acceptance gate (shell: false) if configured
    if (task.spec.acceptanceGate) {
      const evidence = await runAcceptanceGate(
        task.spec.acceptanceGate,
        task.canonicalWorkspace,
        this.allowedGateExecutables,
      );
      task.gateEvidence = evidence;
      task.gatePassed = evidence.passed;

      if (!evidence.passed) {
        const reason = evidence.timedOut
          ? 'acceptance-gate-timeout'
          : `acceptance-gate-failed (exit=${String(evidence.exitCode)})`;
        await this.handleTaskFailure(m, task, evidence.exitCode, reason);
        return;
      }
    } else {
      task.gatePassed = true;
    }

    m.activeWorkspaces.delete(task.canonicalWorkspace);
    task.exitCode = exitCode;
    task.status = 'COMPLETED';
    task.endedAt = new Date().toISOString();
    m.updatedAt = task.endedAt;
    m.version += 1;
    this.persistAndEmit(m);

    await this.scheduleTick(m);
  }

  private async handleTaskTimeout(
    m: InternalMissionRuntime,
    task: InternalTaskRuntime,
  ): Promise<void> {
    if (m.state !== 'RUNNING' || task.handlingCompletion || this.isTaskTerminal(task.status)) {
      return;
    }
    task.handlingCompletion = true;
    if (task.roomId && task.runId) {
      await this.engine
        .stopRoom({ roomId: task.roomId, runId: task.runId })
        .catch(() => {});
    }
    await this.handleTaskFailure(m, task, null, `task-timeout (${task.timeoutMs}ms)`);
  }

  private async handleTaskFailure(
    m: InternalMissionRuntime,
    task: InternalTaskRuntime,
    exitCode: number | null,
    reason: string,
  ): Promise<void> {
    this.clearTaskTimeout(task);
    m.activeWorkspaces.delete(task.canonicalWorkspace);

    if (m.state !== 'RUNNING') return;

    task.exitCode = exitCode;
    task.error = reason;

    // Bounded retry check: attempts is 1-based, maxRetries=1 allows 2 total attempts
    if (task.attempts <= task.maxRetries) {
      task.status = 'QUEUED';
      task.runId = null;
      task.handlingCompletion = false;
      task.retryNotBeforeMs = Date.now() + task.retryBackoffMs * task.attempts;
      m.updatedAt = new Date().toISOString();
      m.version += 1;
      this.persistAndEmit(m);
      this.ensurePollScheduled(m, Math.max(25, task.retryBackoffMs * task.attempts));
      return;
    }

    // Retries exhausted -> mark FAILED and cascade CANCELLED to all transitive dependents
    const nowIso = new Date().toISOString();
    task.status = 'FAILED';
    task.endedAt = nowIso;
    this.blockDownstreamTasks(m, task.spec.id, nowIso);

    m.updatedAt = nowIso;
    m.version += 1;
    this.persistAndEmit(m);

    await this.scheduleTick(m);
  }

  private blockDownstreamTasks(
    m: InternalMissionRuntime,
    failedTaskId: string,
    nowIso: string,
  ): void {
    const queue = [...(m.dependents.get(failedTaskId) ?? [])];
    const visited = new Set<string>();
    while (queue.length > 0) {
      const nextId = queue.shift()!;
      if (visited.has(nextId)) continue;
      visited.add(nextId);
      const t = m.tasks.get(nextId);
      if (t && !this.isTaskTerminal(t.status)) {
        t.status = 'CANCELLED';
        t.endedAt = nowIso;
        t.error = `blocked-by-failed-dependency:${failedTaskId}`;
      }
      for (const child of m.dependents.get(nextId) ?? []) {
        queue.push(child);
      }
    }
  }

  private buildSnapshot(m: InternalMissionRuntime): MissionSnapshot {
    const orderedIds = Array.from(m.tasks.keys()).sort();
    const tasks: MissionTaskSummary[] = [];
    const taskDetails: MissionTaskDetail[] = [];

    for (const id of orderedIds) {
      const t = m.tasks.get(id)!;
      const summary: MissionTaskSummary = {
        id: t.spec.id,
        name: t.spec.name,
        status: t.status,
        roomId: t.roomId,
        dependsOn: [...t.spec.dependsOn],
        attempts: t.attempts,
        exitCode: t.exitCode,
        gatePassed: t.gatePassed,
      };
      tasks.push(summary);
      taskDetails.push({
        ...summary,
        profileId: t.spec.profileId,
        canonicalWorkspace: t.canonicalWorkspace,
        priority: t.priority,
        maxRetries: t.maxRetries,
        startedAt: t.startedAt,
        endedAt: t.endedAt,
        error: t.error,
        gateEvidence: t.gateEvidence ? structuredClone(t.gateEvidence) : null,
      });
    }

    return {
      missionId: m.missionId,
      profile: m.profile,
      name: m.name,
      version: m.version,
      state: m.state,
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
      tasks,
      taskDetails,
      executionOrder: [...m.executionOrder],
      lastResourceDecision: m.lastResourceDecision
        ? structuredClone(m.lastResourceDecision)
        : null,
    };
  }

  private persistAndEmit(m: InternalMissionRuntime): void {
    const snap = this.buildSnapshot(m);
    this.engine.db.upsertMission({
      missionId: snap.missionId,
      profile: snap.profile,
      state: snap.state,
      version: snap.version,
      createdAt: snap.createdAt,
      updatedAt: snap.updatedAt,
      tasks: snap.tasks,
    });
    for (const listener of this.listeners) {
      listener.onMissionPatch?.(snap);
    }
  }

  private resolveWaiters(m: InternalMissionRuntime): void {
    const snap = this.buildSnapshot(m);
    const waiters = m.doneResolvers.splice(0, m.doneResolvers.length);
    for (const resolve of waiters) {
      resolve(snap);
    }
  }
}
