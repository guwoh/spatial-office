import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  resolveExecutableInPath,
  type AdapterSessionParser,
  type AgentAdapter,
  type AgentProfileConfig,
  type KnownPromptSpec,
} from '@spatial-office/agent-sdk';
import { createMockAdapter } from '@spatial-office/adapter-mock';
import { createShellAdapter } from '@spatial-office/adapter-shell';
import { createGeminiAdapter } from '@spatial-office/adapter-gemini';
import { createClaudeAdapter } from '@spatial-office/adapter-claude';
import { createCodexAdapter } from '@spatial-office/adapter-codex';
import {
  MAX_TERMINAL_INPUT_BYTES,
  MAX_TERMINAL_COLS,
  MAX_TERMINAL_ROWS,
  MIN_TERMINAL_COLS,
  MIN_TERMINAL_ROWS,
  type CommandResultCode,
  type CreateRoomRequest,
  type Position,
  type RoomState,
  type UpdateRoomRequest,
} from '@spatial-office/protocol';
import {
  EngineDatabase,
  type BootRecoveryResult,
  type PersistedFloorRow,
} from './database/engine-db.js';
import { WorkspaceWatcher } from './monitoring/workspace-watcher.js';
import {
  PtyManager,
  validateAllowedCwd,
  type ManagedPtySession,
} from './process/pty-manager.js';
import {
  DEFAULT_STALL_POLICY,
  RoomStateMachine,
  systemClock,
  type Clock,
  type RoomInitConfig,
  type StallPolicy,
  type StateTransitionRecord,
} from './state/room-state-machine.js';
import {
  DEFAULT_TERMINAL_BUFFER_MAX_BYTES,
  TerminalRingBuffer,
  type TerminalChunkEntry,
  type TerminalReplayResult,
  type TerminalSnapshotResult,
} from './terminal/ring-buffer.js';

export interface EngineCommandOutcome {
  ok: boolean;
  code: CommandResultCode;
  message: string;
  room?: RoomState;
}

export interface EngineEventListener {
  onRoomCreated?: (state: RoomState) => void;
  onRoomRemoved?: (roomId: string) => void;
  onRoomTransition?: (record: StateTransitionRecord, state: RoomState) => void;
  onTerminalOutput?: (params: {
    roomId: string;
    runId: string;
    entry: TerminalChunkEntry;
  }) => void;
}

export interface EngineCoreOptions {
  dbPath: string;
  allowedWorkspaceRoots: string[];
  profiles?: AgentProfileConfig[];
  rooms?: RoomInitConfig[];
  adapters?: AgentAdapter[];
  maxConcurrentSessions?: number;
  terminalBufferMaxBytes?: number;
  stallPolicy?: StallPolicy;
  stallCheckIntervalMs?: number;
  watcherDebounceMs?: number;
  clock?: Clock;
}

interface RoomRuntime {
  machine: RoomStateMachine;
  buffer: TerminalRingBuffer;
  parser: AdapterSessionParser | null;
  activeAdapter: AgentAdapter | null;
  activeProfileId: string | null;
  watcher: WorkspaceWatcher | null;
  taskCompletedInRun: boolean;
  hadTaskInRun: boolean;
  lastActivityEmitMs: number;
}

/**
 * Core Spatial Office Engine (Control Plane — zero LLM calls).
 * Owns PTY sessions, deterministic state machines, bounded terminal buffers,
 * workspace watchers, stall detection, and SQLite persistence.
 */
export class EngineCore {
  readonly engineInstanceId: string;
  readonly db: EngineDatabase;
  readonly bootRecovery: BootRecoveryResult;

  private readonly ptyManager = new PtyManager();
  private readonly adapters = new Map<string, AgentAdapter>();
  private readonly profiles = new Map<string, AgentProfileConfig>();
  private readonly rooms = new Map<string, RoomRuntime>();
  private readonly allowedWorkspaceRoots: string[];
  private readonly maxConcurrentSessions: number;
  private readonly terminalBufferMaxBytes: number;
  private readonly stallPolicy: StallPolicy;
  private readonly watcherDebounceMs: number;
  private readonly clock: Clock;
  private readonly listeners = new Set<EngineEventListener>();
  private readonly pendingLifecycleRooms = new Set<string>();
  private stallTimer: NodeJS.Timeout | null = null;
  private runCounter = 0;
  private shuttingDown = false;

  constructor(options: EngineCoreOptions) {
    this.engineInstanceId = `engine-${crypto.randomUUID().slice(0, 8)}`;
    this.clock = options.clock ?? systemClock;
    this.allowedWorkspaceRoots = [...options.allowedWorkspaceRoots];
    this.maxConcurrentSessions = options.maxConcurrentSessions ?? 3;
    this.terminalBufferMaxBytes =
      options.terminalBufferMaxBytes ?? DEFAULT_TERMINAL_BUFFER_MAX_BYTES;
    this.stallPolicy = options.stallPolicy ?? DEFAULT_STALL_POLICY;
    this.watcherDebounceMs = options.watcherDebounceMs ?? 150;

    // Register default built-in adapters (zero LLM Control Plane)
    this.registerAdapter(createMockAdapter());
    this.registerAdapter(createShellAdapter());
    this.registerAdapter(createGeminiAdapter());
    this.registerAdapter(createClaudeAdapter());
    this.registerAdapter(createCodexAdapter());
    for (const adapter of options.adapters ?? []) {
      this.registerAdapter(adapter);
    }

    for (const profile of options.profiles ?? []) {
      this.registerProfile(profile);
    }

    // Initialize SQLite and run boot recovery for stale runs
    this.db = new EngineDatabase(options.dbPath);
    this.bootRecovery = this.db.recoverStaleRunsOnBoot(this.clock.nowIso());

    // Load persisted dynamic profiles so dynamic rooms remain startable across restarts
    for (const { roomId, profile } of this.db.loadAllDynamicProfiles()) {
      // Automatically upgrade legacy bare `--noprofile --norc -i` shell profiles to full interactive terminal
      const isLegacyBareShell =
        profile.adapter === 'shell' &&
        !profile.envAllowlist &&
        profile.args.length === 3 &&
        profile.args[0] === '--noprofile' &&
        profile.args[1] === '--norc' &&
        profile.args[2] === '-i';
      if (isLegacyBareShell) {
        const upgraded = this.buildDynamicProfile({
          roomId,
          adapter: 'shell',
          cwd: profile.cwd,
        });
        this.profiles.set(upgraded.profileId, upgraded);
        this.db.upsertDynamicProfile(roomId, upgraded, this.clock.nowIso());
      } else {
        this.profiles.set(profile.profileId, profile);
      }
    }

    // Load persisted rooms first
    const persistedRooms = this.db.loadAllRooms();
    for (const persisted of persistedRooms) {
      this.rooms.set(persisted.roomId, {
        machine: new RoomStateMachine(persisted, this.clock),
        buffer: new TerminalRingBuffer(this.terminalBufferMaxBytes),
        parser: null,
        activeAdapter: null,
        activeProfileId: null,
        watcher: null,
        taskCompletedInRun: false,
        hadTaskInRun: false,
        lastActivityEmitMs: 0,
      });
    }

    // Seed initial configured rooms only on a fresh database (so deleted demo rooms never resurrect)
    const alreadySeeded = this.db.getSetting<boolean>('seeded_initial_rooms', false);
    if (!alreadySeeded && persistedRooms.length === 0 && (options.rooms?.length ?? 0) > 0) {
      for (const roomCfg of options.rooms ?? []) {
        if (!this.rooms.has(roomCfg.roomId)) {
          this.registerRoom(roomCfg);
        }
      }
      this.db.setSetting('seeded_initial_rooms', true, this.clock.nowIso());
    } else if (!alreadySeeded && persistedRooms.length > 0) {
      this.db.setSetting('seeded_initial_rooms', true, this.clock.nowIso());
    }

    // Merge crash-interrupted non-DAG rooms into persisted last_running_room_ids ONCE on boot
    // so subsequent manual stopRoom() calls permanently clear them.
    const interruptedNonDag = this.bootRecovery.interruptedRooms.filter(
      (id) => !id.startsWith('dag-') && this.rooms.has(id),
    );
    if (interruptedNonDag.length > 0) {
      const saved = this.db.getSetting<string[]>('last_running_room_ids', []);
      const merged = new Set<string>([
        ...(Array.isArray(saved) ? saved : []),
        ...interruptedNonDag,
      ]);
      this.db.setSetting(
        'last_running_room_ids',
        Array.from(merged).filter((id) => !id.startsWith('dag-') && this.rooms.has(id)),
        this.clock.nowIso(),
      );
    }

    if ((options.stallCheckIntervalMs ?? 0) > 0) {
      this.stallTimer = setInterval(() => {
        this.runStallCheck();
      }, options.stallCheckIntervalMs);
      this.stallTimer.unref();
    }
  }

  registerAdapter(adapter: AgentAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  listAdapters(): Array<{
    id: string;
    version: string;
    adapterKind: string;
    testedCliVersion: string | null;
  }> {
    return Array.from(this.adapters.values()).map((a) => ({
      id: a.id,
      version: a.version,
      adapterKind: a.adapterKind ?? 'fixture',
      testedCliVersion: a.testedCliVersion ?? null,
    }));
  }

  registerProfile(profile: AgentProfileConfig): void {
    this.profiles.set(profile.profileId, profile);
  }

  getProfile(profileId: string): AgentProfileConfig | undefined {
    return this.profiles.get(profileId);
  }

  getAllowedWorkspaceRoots(): string[] {
    return [...this.allowedWorkspaceRoots];
  }

  addAllowedWorkspaceRoot(dir: string): void {
    const resolved = fs.existsSync(dir) ? fs.realpathSync(dir) : path.resolve(dir);
    if (!this.allowedWorkspaceRoots.includes(resolved)) {
      this.allowedWorkspaceRoots.push(resolved);
    }
  }

  private canonicalizeFloorCwd(cwd: string): string {
    const trimmed = cwd.trim();
    if (!trimmed || trimmed === 'default') return 'default';
    try {
      if (fs.existsSync(trimmed)) {
        return fs.realpathSync(trimmed);
      }
    } catch {
      // fall back to normalized string
    }
    if (/^[a-zA-Z]:[\\/]?$/.test(trimmed)) {
      return `${trimmed[0]!.toUpperCase()}:\\`;
    }
    return trimmed.replace(/[\\/]+$/, '') || '/';
  }

  /**
   * Pure string normalization for floor keys (NEVER touches filesystem realpath
   * so explicit custom keys like "floor-2" stay intact).
   * Handles both POSIX (/foo/bar) and Windows (C:\foo\bar) paths cleanly.
   */
  private normalizeFloorKey(key: string): string {
    const trimmed = key.trim();
    if (!trimmed) return 'default';
    if (/^[a-zA-Z]:[\\/]?$/.test(trimmed)) {
      return `${trimmed[0]!.toUpperCase()}:\\`;
    }
    if (trimmed.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(trimmed)) {
      return trimmed.replace(/[\\/]+$/, '') || '/';
    }
    return trimmed;
  }

  listFloors(): PersistedFloorRow[] {
    return this.db.loadAllFloors();
  }

  upsertFloor(
    cwd: string,
    label: string,
    explicitFloorKey?: string,
  ):
    | { ok: true; floorKey: string; floors: PersistedFloorRow[] }
    | { ok: false; code: CommandResultCode; message: string } {
    const rawCwd = cwd.trim();
    let safeCwd = 'default';
    if (rawCwd !== 'default') {
      try {
        safeCwd = validateAllowedCwd(rawCwd, this.allowedWorkspaceRoots);
      } catch (err) {
        return {
          ok: false,
          code: 'UNAUTHORIZED',
          message: err instanceof Error ? err.message : 'Workspace path rejected',
        };
      }
      if (!fs.existsSync(safeCwd) || !fs.statSync(safeCwd).isDirectory()) {
        return {
          ok: false,
          code: 'INVALID_SCHEMA',
          message: `Workspace directory does not exist: ${safeCwd}`,
        };
      }
    }

    const floorKey = explicitFloorKey
      ? this.normalizeFloorKey(explicitFloorKey)
      : this.normalizeFloorKey(safeCwd);
    const existingFloors = this.db.loadAllFloors();
    const alreadyExists = existingFloors.some((f) => f.floorKey === floorKey);
    if (!alreadyExists && existingFloors.length >= 64) {
      return {
        ok: false,
        code: 'INVALID_SCHEMA',
        message: 'Maximum floor limit reached (64 floors)',
      };
    }

    const cleanLabel = label.trim().slice(0, 80) || path.basename(safeCwd) || 'Floor';
    this.db.upsertFloor(floorKey, safeCwd, cleanLabel, this.clock.nowIso());
    return { ok: true, floorKey, floors: this.db.loadAllFloors() };
  }

  deleteFloor(floorKey: string): PersistedFloorRow[] {
    const rawKey = floorKey.trim();
    if (rawKey) {
      const deleted = this.db.deleteFloor(rawKey);
      if (!deleted) {
        this.db.deleteFloor(this.normalizeFloorKey(rawKey));
      }
    }
    return this.db.loadAllFloors();
  }

  getAutoResumeOnBoot(): boolean {
    return this.db.getSetting<boolean>('auto_resume_on_boot', true);
  }

  setAutoResumeOnBoot(enabled: boolean): boolean {
    const next = Boolean(enabled);
    this.db.setSetting('auto_resume_on_boot', next, this.clock.nowIso());
    return next;
  }

  getLastRunningRoomIds(): string[] {
    const saved = this.db.getSetting<string[]>('last_running_room_ids', []);
    if (!Array.isArray(saved)) return [];
    return Array.from(new Set(saved)).filter(
      (id) => !id.startsWith('dag-') && this.rooms.has(id),
    );
  }

  private persistRunningRoomState(roomId: string, isRunning: boolean): void {
    if (this.shuttingDown || roomId.startsWith('dag-')) return;
    const saved = this.db.getSetting<string[]>('last_running_room_ids', []);
    const next = new Set<string>(Array.isArray(saved) ? saved : []);
    if (isRunning) {
      next.add(roomId);
    } else {
      next.delete(roomId);
    }
    this.db.setSetting(
      'last_running_room_ids',
      Array.from(next).filter((id) => !id.startsWith('dag-') && this.rooms.has(id)),
      this.clock.nowIso(),
    );
  }

  async resumePreviousSession(): Promise<{
    resumed: string[];
    failed: Array<{ roomId: string; message: string }>;
  }> {
    const candidates = this.getLastRunningRoomIds();
    const resumed: string[] = [];
    const failed: Array<{ roomId: string; message: string }> = [];

    for (const roomId of candidates) {
      const rt = this.rooms.get(roomId);
      if (!rt) continue;
      const state = rt.machine.getState();
      if (rt.machine.isRunActive() || this.ptyManager.get(roomId)) {
        continue;
      }
      const profileId =
        state.defaultProfileId ??
        rt.activeProfileId ??
        (roomId === 'room-001'
          ? 'demo-shell'
          : roomId === 'room-002'
            ? 'demo-work'
            : roomId === 'room-003'
              ? 'demo-prompt'
              : `dyn-${roomId}`);
      const outcome = await this.startRoom({ roomId, profileId });
      if (outcome.ok) {
        resumed.push(roomId);
      } else {
        failed.push({ roomId, message: outcome.message });
        if (
          outcome.code === 'UNKNOWN_ROOM' ||
          outcome.code === 'INVALID_SCHEMA' ||
          outcome.code === 'UNAUTHORIZED'
        ) {
          this.persistRunningRoomState(roomId, false);
        }
      }
    }

    return { resumed, failed };
  }

  private allocateGridPosition(): Position {
    const occupied = new Set(
      Array.from(this.rooms.values()).map((r) => {
        const p = r.machine.getState().position;
        return `${p.x},${p.y}`;
      }),
    );
    // Expand in balanced square rings (2x2 -> 3x2 -> 3x3 -> 4x4) so the unified house stays compact
    for (let ring = 0; ring < 25; ring++) {
      for (let y = 0; y < ring; y++) {
        if (!occupied.has(`${ring},${y}`)) {
          return { x: ring, y };
        }
      }
      for (let x = 0; x < ring; x++) {
        if (!occupied.has(`${x},${ring}`)) {
          return { x, y: ring };
        }
      }
      if (!occupied.has(`${ring},${ring}`)) {
        return { x: ring, y: ring };
      }
    }
    return { x: 0, y: this.rooms.size };
  }

  private buildPathWithLocalBin(): string {
    const cur = process.env.PATH ?? '';
    if (process.platform === 'win32') {
      return cur;
    }
    const localBinDir = path.join(os.homedir(), '.local', 'bin');
    const parts = cur.split(path.delimiter).filter(Boolean);
    if (!parts.includes(localBinDir)) {
      parts.unshift(localBinDir);
    }
    return parts.join(path.delimiter);
  }

  private resolveWindowsCliLaunch(
    binaryName: string,
    cliArgs: string[],
  ): { executable: string; args: string[] } {
    const resolved = resolveExecutableInPath(binaryName);
    if (process.platform === 'win32' && resolved && /\.(cmd|bat)$/i.test(resolved)) {
      return {
        executable: process.env.ComSpec || 'cmd.exe',
        args: ['/d', '/s', '/c', resolved, ...cliArgs],
      };
    }
    return {
      executable: resolved ?? binaryName,
      args: cliArgs,
    };
  }

  private buildTmuxSessionName(roomId: string): string {
    const sanitized = roomId.replace(/[^a-zA-Z0-9_-]/g, '');
    if (sanitized.length <= 20) {
      return `so-${sanitized}`;
    }
    const digest = crypto.createHash('sha256').update(roomId).digest('hex').slice(0, 8);
    return `so-${sanitized.slice(-11)}-${digest}`;
  }

  private extractCanonicalLaunchArgs(
    adapter: string,
    profile: AgentProfileConfig | undefined,
  ): string[] {
    if (!profile) return [];
    if (adapter === 'shell') {
      const exeLower = path.basename(profile.executable).toLowerCase();
      if (exeLower === 'tmux' || profile.args[0] === 'new-session') {
        return ['--tmux'];
      }
      if (exeLower === 'cmd.exe' || exeLower === 'cmd') {
        return ['--cmd'];
      }
      if (
        (profile.args.length === 1 && (profile.args[0] === '-i' || profile.args[0] === '-NoLogo')) ||
        profile.args.length === 0
      ) {
        return [];
      }
    }
    // Strip Windows cmd.exe /d /s /c <wrapper.cmd> prefix when inspecting CLI args
    if (
      process.platform === 'win32' &&
      path.basename(profile.executable).toLowerCase() === 'cmd.exe' &&
      profile.args.length >= 4 &&
      profile.args[0] === '/d' &&
      profile.args[1] === '/s' &&
      profile.args[2] === '/c'
    ) {
      return profile.args.slice(4);
    }
    return [...profile.args];
  }

  private buildDynamicProfile(params: {
    roomId: string;
    adapter: string;
    cwd: string;
    args?: string[];
    task?: string | null;
  }): AgentProfileConfig {
    const profileId = `dyn-${params.roomId}`;
    const mockScript = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../../fixtures/agents/mock-agent.mjs',
    );
    const crossPlatformEnvAllowlist = [
      'PATH',
      'HOME',
      'USER',
      'LOGNAME',
      'SHELL',
      'LANG',
      'LC_ALL',
      'TERM',
      'COLORTERM',
      'LS_COLORS',
      'XDG_RUNTIME_DIR',
      'XDG_CONFIG_HOME',
      'XDG_DATA_HOME',
      'USERPROFILE',
      'HOMEDRIVE',
      'HOMEPATH',
      'USERNAME',
      'APPDATA',
      'LOCALAPPDATA',
      'SystemRoot',
      'ComSpec',
      'PATHEXT',
      'TEMP',
      'TMP',
      'PROMPT',
    ];
    switch (params.adapter) {
      case 'shell': {
        const termEnvOverrides: Record<string, string> = {
          PATH: this.buildPathWithLocalBin(),
          TERM: 'xterm-256color',
          COLORTERM: 'truecolor',
        };
        if (process.platform === 'win32') {
          const wantsCmd = params.args?.[0] === '--cmd';
          if (wantsCmd) {
            return {
              profileId,
              adapter: 'shell',
              cwd: params.cwd,
              executable: process.env.ComSpec || 'cmd.exe',
              args: [],
              envAllowlist: crossPlatformEnvAllowlist,
              envOverrides: termEnvOverrides,
            };
          }
          const psExe =
            resolveExecutableInPath('pwsh') ??
            resolveExecutableInPath('powershell') ??
            'powershell.exe';
          const customArgs = (params.args ?? []).filter(
            (a) => a !== '--tmux' && a !== '--cmd',
          );
          return {
            profileId,
            adapter: 'shell',
            cwd: params.cwd,
            executable: psExe,
            args: customArgs.length > 0 ? customArgs : ['-NoLogo'],
            envAllowlist: crossPlatformEnvAllowlist,
            envOverrides: termEnvOverrides,
          };
        }

        const wantsTmux = params.args?.[0] === '--tmux';
        if (wantsTmux) {
          const tmuxBin =
            resolveExecutableInPath('tmux') ??
            (fs.existsSync('/usr/bin/tmux') ? '/usr/bin/tmux' : 'tmux');
          const sessionName = this.buildTmuxSessionName(params.roomId);
          return {
            profileId,
            adapter: 'shell',
            cwd: params.cwd,
            executable: tmuxBin,
            args: ['new-session', '-A', '-s', sessionName],
            envAllowlist: crossPlatformEnvAllowlist,
            envOverrides: termEnvOverrides,
          };
        }
        const posixArgs = (params.args ?? []).filter((a) => a !== '--cmd');
        return {
          profileId,
          adapter: 'shell',
          cwd: params.cwd,
          executable: process.env.SHELL || '/bin/bash',
          args: posixArgs.length > 0 ? posixArgs : ['-i'],
          envAllowlist: crossPlatformEnvAllowlist,
          envOverrides: termEnvOverrides,
        };
      }
      case 'gemini': {
        const rawArgs =
          params.args && params.args.length > 0
            ? params.args
            : params.task
              ? ['-i', params.task]
              : [];
        const launch = this.resolveWindowsCliLaunch('gemini', rawArgs);
        return {
          profileId,
          adapter: 'gemini',
          cwd: params.cwd,
          executable: launch.executable,
          args: launch.args,
          envAllowlist: crossPlatformEnvAllowlist,
          envOverrides: { PATH: this.buildPathWithLocalBin() },
        };
      }
      case 'claude': {
        const rawArgs =
          params.args && params.args.length > 0
            ? params.args
            : params.task
              ? ['-p', params.task]
              : [];
        const launch = this.resolveWindowsCliLaunch('claude', rawArgs);
        return {
          profileId,
          adapter: 'claude',
          cwd: params.cwd,
          executable: launch.executable,
          args: launch.args,
          envAllowlist: crossPlatformEnvAllowlist,
          envOverrides: { PATH: this.buildPathWithLocalBin() },
        };
      }
      case 'codex': {
        const rawArgs =
          params.args && params.args.length > 0
            ? params.args
            : params.task
              ? [params.task]
              : [];
        const launch = this.resolveWindowsCliLaunch('codex', rawArgs);
        return {
          profileId,
          adapter: 'codex',
          cwd: params.cwd,
          executable: launch.executable,
          args: launch.args,
          envAllowlist: crossPlatformEnvAllowlist,
          envOverrides: { PATH: this.buildPathWithLocalBin() },
        };
      }
      case 'mock':
      default:
        return {
          profileId,
          adapter: params.adapter,
          cwd: params.cwd,
          executable: process.execPath,
          args:
            params.args && params.args.length > 0
              ? params.args
              : [
                  mockScript,
                  '--mode',
                  'work',
                  '--step-ms',
                  '500',
                  '--steps',
                  '20',
                  '--task',
                  params.task ?? 'dynamic-task',
                  '--stay-alive',
                ],
        };
    }
  }

  async createRoom(params: CreateRoomRequest): Promise<EngineCommandOutcome> {
    if (this.shuttingDown) {
      return {
        ok: false,
        code: 'INTERNAL_ERROR',
        message: 'Engine is shutting down',
      };
    }

    const adapter = this.adapters.get(params.adapter);
    if (!adapter) {
      return {
        ok: false,
        code: 'UNSUPPORTED',
        message: `Adapter not registered: ${params.adapter}`,
      };
    }

    const roomId =
      params.roomId ?? `room-dyn-${crypto.randomUUID().slice(0, 8)}`;
    if (this.rooms.has(roomId)) {
      return {
        ok: false,
        code: 'INVALID_SCHEMA',
        message: `Room already exists: ${roomId}`,
      };
    }

    let safeCwd: string;
    try {
      safeCwd = validateAllowedCwd(params.cwd, this.allowedWorkspaceRoots);
    } catch (err) {
      return {
        ok: false,
        code: 'UNAUTHORIZED',
        message: err instanceof Error ? err.message : 'Workspace path rejected',
      };
    }

    if (!fs.existsSync(safeCwd) || !fs.statSync(safeCwd).isDirectory()) {
      return {
        ok: false,
        code: 'INVALID_SCHEMA',
        message: `Workspace directory does not exist: ${safeCwd}`,
      };
    }

    const profile = this.buildDynamicProfile({
      roomId,
      adapter: params.adapter,
      cwd: safeCwd,
      args: params.args,
      task: params.task,
    });

    // Validate launch arguments via adapter before persisting
    try {
      adapter.buildLaunchSpec(profile);
    } catch (err) {
      return {
        ok: false,
        code: 'UNAUTHORIZED',
        message:
          err instanceof Error
            ? err.message
            : 'Unsafe CLI launch arguments rejected',
      };
    }

    const agentId =
      params.agentId ?? `${params.adapter}-${crypto.randomUUID().slice(0, 6)}`;
    const position = params.position ?? this.allocateGridPosition();

    const machine = new RoomStateMachine(
      {
        roomId,
        agentId,
        name: params.name,
        adapter: params.adapter,
        cwd: safeCwd,
        ...(params.floorKey !== undefined
          ? { floorKey: this.normalizeFloorKey(params.floorKey) }
          : {}),
        launchArgs: this.extractCanonicalLaunchArgs(params.adapter, profile),
        defaultProfileId: profile.profileId,
        position,
      },
      this.clock,
    );

    const runtime: RoomRuntime = {
      machine,
      buffer: new TerminalRingBuffer(this.terminalBufferMaxBytes),
      parser: null,
      activeAdapter: null,
      activeProfileId: profile.profileId,
      watcher: null,
      taskCompletedInRun: false,
      hadTaskInRun: false,
      lastActivityEmitMs: 0,
    };

    const nowIso = this.clock.nowIso();
    const state = machine.getState();
    this.rooms.set(roomId, runtime);
    this.profiles.set(profile.profileId, profile);
    this.db.upsertRoom(state, nowIso);
    this.db.upsertDynamicProfile(roomId, profile, nowIso);

    for (const listener of this.listeners) {
      listener.onRoomCreated?.(state);
    }

    if (params.autoStart) {
      const startRes = await this.startRoom({
        roomId,
        profileId: profile.profileId,
      });
      if (!startRes.ok) {
        return {
          ...startRes,
          room: this.rooms.get(roomId)?.machine.getState() ?? state,
        };
      }
      return startRes;
    }

    return {
      ok: true,
      code: 'OK',
      message: `Created room ${roomId}`,
      room: state,
    };
  }

  updateRoom(
    roomId: string,
    params: UpdateRoomRequest,
  ): EngineCommandOutcome {
    const rt = this.rooms.get(roomId);
    if (!rt) {
      return {
        ok: false,
        code: 'UNKNOWN_ROOM',
        message: `Unknown room: ${roomId}`,
      };
    }

    const current = rt.machine.getState();
    if (rt.machine.isRunActive() || this.ptyManager.get(roomId)) {
      return {
        ok: false,
        code: 'ALREADY_RUNNING',
        message: `Cannot update room ${roomId} while it is running`,
        room: current,
      };
    }

    const nextAdapterId = params.adapter ?? current.adapter;
    const adapter = this.adapters.get(nextAdapterId);
    if (!adapter) {
      return {
        ok: false,
        code: 'UNSUPPORTED',
        message: `Adapter not registered: ${nextAdapterId}`,
        room: current,
      };
    }

    let safeCwd = current.cwd ?? null;
    if (params.cwd !== undefined) {
      try {
        safeCwd = validateAllowedCwd(params.cwd, this.allowedWorkspaceRoots);
      } catch (err) {
        return {
          ok: false,
          code: 'UNAUTHORIZED',
          message: err instanceof Error ? err.message : 'Workspace path rejected',
          room: current,
        };
      }
      if (!fs.existsSync(safeCwd) || !fs.statSync(safeCwd).isDirectory()) {
        return {
          ok: false,
          code: 'INVALID_SCHEMA',
          message: `Workspace directory does not exist: ${safeCwd}`,
          room: current,
        };
      }
    }

    let nextProfileId = current.defaultProfileId ?? rt.activeProfileId ?? null;
    const existingProfile = nextProfileId ? this.profiles.get(nextProfileId) : undefined;
    const effectiveCwd = safeCwd ?? existingProfile?.cwd ?? null;
    const adapterChanged =
      params.adapter !== undefined && params.adapter !== current.adapter;
    const needsProfileRebuild =
      effectiveCwd !== null &&
      (adapterChanged ||
        params.args !== undefined ||
        params.cwd !== undefined ||
        (params.task !== undefined && params.task !== current.task.name));

    let nextLaunchArgs: string[] | undefined;
    if (needsProfileRebuild && effectiveCwd !== null) {
      const preservedArgs = !adapterChanged
        ? this.extractCanonicalLaunchArgs(nextAdapterId, existingProfile)
        : undefined;
      const rebuilt = this.buildDynamicProfile({
        roomId,
        adapter: nextAdapterId,
        cwd: effectiveCwd,
        args: params.args !== undefined ? params.args : preservedArgs,
        task: params.task,
      });
      try {
        adapter.buildLaunchSpec(rebuilt);
      } catch (err) {
        return {
          ok: false,
          code: 'UNAUTHORIZED',
          message:
            err instanceof Error
              ? err.message
              : 'Unsafe CLI launch arguments rejected',
          room: current,
        };
      }
      this.profiles.set(rebuilt.profileId, rebuilt);
      this.db.upsertDynamicProfile(roomId, rebuilt, this.clock.nowIso());
      nextProfileId = rebuilt.profileId;
      rt.activeProfileId = rebuilt.profileId;
      nextLaunchArgs = this.extractCanonicalLaunchArgs(nextAdapterId, rebuilt);
    }

    const normalizedFloorKey =
      params.floorKey === undefined
        ? undefined
        : params.floorKey === null || params.floorKey.trim().length === 0
          ? null
          : this.normalizeFloorKey(params.floorKey);

    const tr = rt.machine.updateMetadata({
      ...(params.name !== undefined ? { name: params.name } : {}),
      ...(params.adapter !== undefined ? { adapter: params.adapter } : {}),
      ...(params.cwd !== undefined ? { cwd: safeCwd } : {}),
      ...(normalizedFloorKey !== undefined ? { floorKey: normalizedFloorKey } : {}),
      ...(nextLaunchArgs !== undefined ? { launchArgs: nextLaunchArgs } : {}),
      ...(nextProfileId !== null ? { defaultProfileId: nextProfileId } : {}),
      ...(params.position !== undefined ? { position: params.position } : {}),
    });

    this.persistAndEmit(rt, tr);
    return {
      ok: true,
      code: 'OK',
      message: `Updated room ${roomId}`,
      room: rt.machine.getState(),
    };
  }

  async deleteRoom(roomId: string): Promise<EngineCommandOutcome> {
    if (this.pendingLifecycleRooms.has(roomId)) {
      return {
        ok: false,
        code: 'ALREADY_RUNNING',
        message: `Lifecycle operation already in progress for room ${roomId}`,
      };
    }
    const rt = this.rooms.get(roomId);
    if (!rt) {
      return {
        ok: false,
        code: 'UNKNOWN_ROOM',
        message: `Unknown room: ${roomId}`,
      };
    }

    this.pendingLifecycleRooms.add(roomId);
    try {
      const session = this.ptyManager.get(roomId);
      if (session) {
        await session.stop();
      }
      await this.closeWatcher(rt);

      const profileId = rt.machine.getState().defaultProfileId ?? `dyn-${roomId}`;
      const existingProfile = this.profiles.get(profileId);
      // Best-effort cleanup of detached tmux session when permanently deleting a tmux room
      if (
        process.platform !== 'win32' &&
        existingProfile?.adapter === 'shell' &&
        (existingProfile.executable.endsWith('tmux') ||
          existingProfile.args[0] === 'new-session')
      ) {
        try {
          const tmuxBin = fs.existsSync('/usr/bin/tmux') ? '/usr/bin/tmux' : 'tmux';
          const sessionName =
            existingProfile.args[3] ?? this.buildTmuxSessionName(roomId);
          spawnSync(tmuxBin, ['kill-session', '-t', sessionName], {
            stdio: 'ignore',
            timeout: 2000,
          });
        } catch {
          // Non-fatal if tmux server isn't running
        }
      }

      this.persistRunningRoomState(roomId, false);
      this.rooms.delete(roomId);
      if (profileId.startsWith('dyn-')) {
        this.profiles.delete(profileId);
      }
      this.db.deleteRoom(roomId);

      for (const listener of this.listeners) {
        listener.onRoomRemoved?.(roomId);
      }

      return {
        ok: true,
        code: 'OK',
        message: `Deleted room ${roomId}`,
      };
    } finally {
      this.pendingLifecycleRooms.delete(roomId);
    }
  }

  registerRoom(config: RoomInitConfig): RoomState {
    const existing = this.rooms.get(config.roomId);
    if (existing) {
      return existing.machine.getState();
    }
    const machine = new RoomStateMachine(config, this.clock);
    const runtime: RoomRuntime = {
      machine,
      buffer: new TerminalRingBuffer(this.terminalBufferMaxBytes),
      parser: null,
      activeAdapter: null,
      activeProfileId: null,
      watcher: null,
      taskCompletedInRun: false,
      hadTaskInRun: false,
      lastActivityEmitMs: 0,
    };
    this.rooms.set(config.roomId, runtime);
    const state = machine.getState();
    this.db.upsertRoom(state, this.clock.nowIso());
    return state;
  }

  addListener(listener: EngineEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getRoomState(roomId: string): RoomState | null {
    return this.rooms.get(roomId)?.machine.getState() ?? null;
  }

  listRooms(): RoomState[] {
    return Array.from(this.rooms.values()).map((r) => r.machine.getState());
  }

  activeSessionCount(): number {
    return this.ptyManager.activeCount();
  }

  getTerminalSnapshot(roomId: string): {
    runId: string;
    snapshot: TerminalSnapshotResult;
  } | null {
    const rt = this.rooms.get(roomId);
    if (!rt) return null;
    const state = rt.machine.getState();
    if (!state.runId) return null;
    return {
      runId: state.runId,
      snapshot: rt.buffer.snapshot(),
    };
  }

  replayTerminalAfter(
    roomId: string,
    lastOutputSeq: number,
  ): { runId: string; replay: TerminalReplayResult } | null {
    const rt = this.rooms.get(roomId);
    if (!rt) return null;
    const state = rt.machine.getState();
    if (!state.runId) return null;
    return {
      runId: state.runId,
      replay: rt.buffer.replayAfter(lastOutputSeq),
    };
  }

  async startRoom(params: {
    roomId: string;
    profileId: string;
    expectedVersion?: number;
    persistForAutoResume?: boolean;
  }): Promise<EngineCommandOutcome> {
    if (this.shuttingDown) {
      return {
        ok: false,
        code: 'INTERNAL_ERROR',
        message: 'Engine is shutting down',
      };
    }
    if (this.pendingLifecycleRooms.has(params.roomId)) {
      return {
        ok: false,
        code: 'ALREADY_RUNNING',
        message: `Lifecycle operation already in progress for room ${params.roomId}`,
      };
    }

    const rt = this.rooms.get(params.roomId);
    if (!rt) {
      return {
        ok: false,
        code: 'UNKNOWN_ROOM',
        message: `Unknown room: ${params.roomId}`,
      };
    }

    const currentState = rt.machine.getState();
    if (
      params.expectedVersion !== undefined &&
      currentState.version !== params.expectedVersion
    ) {
      return {
        ok: false,
        code: 'STALE_VERSION',
        message: `Version mismatch: expected ${currentState.version}, got ${params.expectedVersion}`,
        room: currentState,
      };
    }

    if (rt.machine.isRunActive() || this.ptyManager.get(params.roomId)) {
      return {
        ok: false,
        code: 'ALREADY_RUNNING',
        message: `Room ${params.roomId} already has an active run (${currentState.runId})`,
        room: currentState,
      };
    }

    if (this.ptyManager.activeCount() >= this.maxConcurrentSessions) {
      return {
        ok: false,
        code: 'RATE_LIMITED',
        message: `Concurrency limit reached (${this.maxConcurrentSessions} active sessions)`,
        room: currentState,
      };
    }

    const profile = this.profiles.get(params.profileId);
    if (!profile) {
      return {
        ok: false,
        code: 'INVALID_SCHEMA',
        message: `Unknown or unauthorized profileId: ${params.profileId}`,
        room: currentState,
      };
    }

    const adapter = this.adapters.get(profile.adapter);
    if (!adapter) {
      return {
        ok: false,
        code: 'UNSUPPORTED',
        message: `Adapter not registered: ${profile.adapter}`,
        room: currentState,
      };
    }

    let safeCwd: string;
    try {
      safeCwd = validateAllowedCwd(profile.cwd, this.allowedWorkspaceRoots);
    } catch (err) {
      return {
        ok: false,
        code: 'UNAUTHORIZED',
        message: err instanceof Error ? err.message : 'Workspace path rejected',
        room: currentState,
      };
    }

    let launchSpec: ReturnType<AgentAdapter['buildLaunchSpec']>;
    try {
      launchSpec = adapter.buildLaunchSpec({ ...profile, cwd: safeCwd });
    } catch (err) {
      return {
        ok: false,
        code: 'UNAUTHORIZED',
        message: err instanceof Error ? err.message : 'Unsafe CLI launch arguments rejected',
        room: currentState,
      };
    }

    this.pendingLifecycleRooms.add(params.roomId);
    try {
      // Close any previous watcher before starting new run
      await this.closeWatcher(rt);

      this.runCounter += 1;
      const runId = `run-${this.engineInstanceId.slice(-4)}-${String(this.runCounter).padStart(4, '0')}`;

      rt.buffer.clear();
      rt.parser = adapter.createSessionParser();
      rt.activeAdapter = adapter;
      rt.activeProfileId = profile.profileId;
      rt.taskCompletedInRun = false;
      rt.hadTaskInRun = false;

      const startTransition = rt.machine.beginStart(runId, adapter.id);
      this.persistAndEmit(rt, startTransition);

      this.db.insertRun({
        runId,
        roomId: params.roomId,
        adapter: adapter.id,
        profileId: profile.profileId,
        pid: null,
        status: 'STARTING',
        startedAt: startTransition.timestamp,
      });

      let session: ManagedPtySession;
      try {
        session = this.ptyManager.spawn(
          params.roomId,
          runId,
          launchSpec,
          {
            onData: (cbRunId, chunk) => this.handlePtyData(params.roomId, cbRunId, chunk),
            onExit: (cbRunId, info) => this.handlePtyExit(params.roomId, cbRunId, info),
          },
          () => this.clock.nowIso(),
        );
      } catch (err) {
        const reason = `spawn-failed: ${err instanceof Error ? err.message : String(err)}`;
        const failTr = rt.machine.markSpawnFailed(runId, reason);
        if (failTr) {
          this.persistAndEmit(rt, failTr);
        }
        this.db.updateRun({
          runId,
          status: 'FAILED',
          endedAt: this.clock.nowIso(),
          reason,
        });
        return {
          ok: false,
          code: 'INTERNAL_ERROR',
          message: reason,
          room: rt.machine.getState(),
        };
      }

      const spawnTr = rt.machine.markSpawned(runId, session.pid, session.startedAt);
      if (spawnTr) {
        this.persistAndEmit(rt, spawnTr);
      }
      this.db.updateRun({
        runId,
        pid: session.pid,
        status: 'RUNNING',
      });

      // Persist running state BEFORE async watcher.start() so fast-exiting processes
      // cannot lose their exit cleanup race.
      if (params.persistForAutoResume !== false) {
        this.persistRunningRoomState(params.roomId, true);
      }

      // Start scoped workspace watcher for this room
      const watcher = new WorkspaceWatcher(safeCwd, {
        debounceMs: this.watcherDebounceMs,
        onFilesChanged: (count) => {
          if (rt.machine.getState().runId !== runId) return;
          const tr = rt.machine.recordFileChange(count);
          if (tr) {
            this.persistAndEmit(rt, tr);
          }
        },
      });
      rt.watcher = watcher;
      await watcher.start();

      // If process exited or engine started shutting down while watcher.start() awaited, clean up immediately
      if (
        this.shuttingDown ||
        rt.machine.getState().runId !== runId ||
        !rt.machine.isRunActive()
      ) {
        await this.closeWatcher(rt);
      }

      return {
        ok: true,
        code: 'OK',
        message: `Started room ${params.roomId} with run ${runId} (pid ${session.pid})`,
        room: rt.machine.getState(),
      };
    } finally {
      this.pendingLifecycleRooms.delete(params.roomId);
    }
  }

  async stopRoom(params: {
    roomId: string;
    runId?: string;
    expectedVersion?: number;
    graceMs?: number;
  }): Promise<EngineCommandOutcome> {
    const rt = this.rooms.get(params.roomId);
    if (!rt) {
      return {
        ok: false,
        code: 'UNKNOWN_ROOM',
        message: `Unknown room: ${params.roomId}`,
      };
    }

    const state = rt.machine.getState();
    if (
      params.expectedVersion !== undefined &&
      state.version !== params.expectedVersion
    ) {
      return {
        ok: false,
        code: 'STALE_VERSION',
        message: `Version mismatch: expected ${state.version}, got ${params.expectedVersion}`,
        room: state,
      };
    }

    if (params.runId !== undefined && state.runId !== params.runId) {
      return {
        ok: false,
        code: 'STALE_RUN',
        message: `Run mismatch: expected ${state.runId ?? 'none'}, got ${params.runId}`,
        room: state,
      };
    }

    const session = this.ptyManager.get(params.roomId);
    if (!session) {
      return {
        ok: false,
        code: 'NOT_RUNNING',
        message: `Room ${params.roomId} is not running`,
        room: state,
      };
    }

    await session.stop(params.graceMs);
    await this.closeWatcher(rt);
    this.persistRunningRoomState(params.roomId, false);

    return {
      ok: true,
      code: 'OK',
      message: `Stopped room ${params.roomId} run ${session.runId}`,
      room: rt.machine.getState(),
    };
  }

  async restartRoom(params: {
    roomId: string;
    profileId?: string;
    expectedVersion?: number;
  }): Promise<EngineCommandOutcome> {
    const rt = this.rooms.get(params.roomId);
    if (!rt) {
      return {
        ok: false,
        code: 'UNKNOWN_ROOM',
        message: `Unknown room: ${params.roomId}`,
      };
    }

    const state = rt.machine.getState();
    if (
      params.expectedVersion !== undefined &&
      state.version !== params.expectedVersion
    ) {
      return {
        ok: false,
        code: 'STALE_VERSION',
        message: `Version mismatch: expected ${state.version}, got ${params.expectedVersion}`,
        room: state,
      };
    }

    const targetProfileId = params.profileId ?? rt.activeProfileId;
    if (!targetProfileId) {
      return {
        ok: false,
        code: 'INVALID_SCHEMA',
        message: `No profileId provided or previously used for room ${params.roomId}`,
        room: state,
      };
    }

    const existingSession = this.ptyManager.get(params.roomId);
    if (existingSession) {
      await existingSession.stop();
      await this.closeWatcher(rt);
    }

    return this.startRoom({
      roomId: params.roomId,
      profileId: targetProfileId,
    });
  }

  sendInput(params: {
    roomId: string;
    runId: string;
    data: string;
  }): EngineCommandOutcome {
    const rt = this.rooms.get(params.roomId);
    if (!rt) {
      return {
        ok: false,
        code: 'UNKNOWN_ROOM',
        message: `Unknown room: ${params.roomId}`,
      };
    }

    const state = rt.machine.getState();
    if (state.runId !== params.runId) {
      return {
        ok: false,
        code: 'STALE_RUN',
        message: `Run mismatch: expected ${state.runId ?? 'none'}, got ${params.runId}`,
        room: state,
      };
    }

    if (
      params.data.length === 0 ||
      Buffer.byteLength(params.data, 'utf8') > MAX_TERMINAL_INPUT_BYTES
    ) {
      return {
        ok: false,
        code: 'INVALID_SCHEMA',
        message: `Terminal input must be 1..${MAX_TERMINAL_INPUT_BYTES} bytes`,
        room: state,
      };
    }

    const session = this.ptyManager.get(params.roomId);
    if (!session || session.runId !== params.runId || session.isExited()) {
      return {
        ok: false,
        code: 'NOT_RUNNING',
        message: `No active PTY for room ${params.roomId} run ${params.runId}`,
        room: state,
      };
    }

    session.write(params.data);
    // If operator answered a confirmation or UNKNOWN prompt directly in the terminal, clear WAITING_INPUT
    if (
      state.status === 'WAITING_INPUT' &&
      state.pendingInput &&
      (params.data.includes('\r') || params.data.includes('\n') || params.data === '\x1b')
    ) {
      const opts = state.pendingInput.options;
      let armed = false;
      if (opts.length > 0) {
        const chosen = params.data === '\x1b' ? opts[opts.length - 1]! : opts[0]!;
        const tr = rt.machine.validateAndMarkPromptResponse({
          promptId: state.pendingInput.id,
          runId: params.runId,
          option: chosen,
          expectedVersion: state.version,
        });
        armed = tr.ok;
      } else {
        armed = rt.machine.markManualPromptAnswered(params.runId);
      }
      if (armed) {
        const ev = rt.machine.applyAdapterEvent(params.runId, {
          type: 'activity',
          detail: 'operator-terminal-response',
          source: 'terminal',
        });
        if (ev) {
          this.persistAndEmit(rt, ev);
        }
      }
    }
    return {
      ok: true,
      code: 'OK',
      message: 'Input delivered to PTY',
      room: rt.machine.getState(),
    };
  }

  resizeTerminal(params: {
    roomId: string;
    runId: string;
    cols: number;
    rows: number;
  }): EngineCommandOutcome {
    const rt = this.rooms.get(params.roomId);
    if (!rt) {
      return {
        ok: false,
        code: 'UNKNOWN_ROOM',
        message: `Unknown room: ${params.roomId}`,
      };
    }

    const state = rt.machine.getState();
    if (state.runId !== params.runId) {
      return {
        ok: false,
        code: 'STALE_RUN',
        message: `Run mismatch: expected ${state.runId ?? 'none'}, got ${params.runId}`,
        room: state,
      };
    }

    if (
      !Number.isInteger(params.cols) ||
      !Number.isInteger(params.rows) ||
      params.cols < MIN_TERMINAL_COLS ||
      params.cols > MAX_TERMINAL_COLS ||
      params.rows < MIN_TERMINAL_ROWS ||
      params.rows > MAX_TERMINAL_ROWS
    ) {
      return {
        ok: false,
        code: 'INVALID_SCHEMA',
        message: `Invalid terminal size ${params.cols}x${params.rows}`,
        room: state,
      };
    }

    const session = this.ptyManager.get(params.roomId);
    if (!session || session.runId !== params.runId || session.isExited()) {
      return {
        ok: false,
        code: 'NOT_RUNNING',
        message: `No active PTY for room ${params.roomId} run ${params.runId}`,
        room: state,
      };
    }

    session.resize(params.cols, params.rows);
    return {
      ok: true,
      code: 'OK',
      message: `Resized to ${params.cols}x${params.rows}`,
      room: state,
    };
  }

  /**
   * Respond to a validated known prompt once.
   * Never auto-approves; validates room, runId, promptId, expectedVersion, and option.
   */
  respondPrompt(params: {
    roomId: string;
    runId: string;
    promptId: string;
    option: string;
    expectedVersion: number;
  }): EngineCommandOutcome {
    const rt = this.rooms.get(params.roomId);
    if (!rt) {
      return {
        ok: false,
        code: 'UNKNOWN_ROOM',
        message: `Unknown room: ${params.roomId}`,
      };
    }

    const session = this.ptyManager.get(params.roomId);
    if (!session || session.runId !== params.runId || session.isExited()) {
      return {
        ok: false,
        code: 'STALE_RUN',
        message: `No active PTY for room ${params.roomId} run ${params.runId}`,
        room: rt.machine.getState(),
      };
    }

    const adapter = rt.activeAdapter;
    if (!adapter) {
      return {
        ok: false,
        code: 'UNSUPPORTED',
        message: 'No active adapter',
        room: rt.machine.getState(),
      };
    }

    const check = rt.machine.validateAndMarkPromptResponse(params);
    if (!check.ok) {
      return {
        ok: false,
        code: check.code,
        message: check.message,
        room: rt.machine.getState(),
      };
    }

    const formatted = adapter.formatApproval(
      check.prompt as KnownPromptSpec,
      params.option,
    );
    if (formatted === null) {
      return {
        ok: false,
        code: 'UNSUPPORTED',
        message: 'Adapter declined to format approval; answer manually in terminal',
        room: rt.machine.getState(),
      };
    }

    session.write(formatted);
    return {
      ok: true,
      code: 'OK',
      message: `Prompt ${params.promptId} response sent`,
      room: rt.machine.getState(),
    };
  }

  /**
   * Run deterministic stall evaluation across all active rooms.
   * Never kills any process.
   */
  runStallCheck(): StateTransitionRecord[] {
    const transitions: StateTransitionRecord[] = [];
    for (const rt of this.rooms.values()) {
      if (!rt.machine.isRunActive()) continue;
      const tr = rt.machine.evaluateStall({
        policy: this.stallPolicy,
        quietInferenceExpected:
          rt.activeAdapter?.capabilities.quietInferenceExpected ?? false,
      });
      if (tr) {
        this.persistAndEmit(rt, tr);
        transitions.push(tr);
      }
    }
    return transitions;
  }

  async shutdown(graceMs = 1500): Promise<void> {
    this.shuttingDown = true;
    if (this.stallTimer) {
      clearInterval(this.stallTimer);
      this.stallTimer = null;
    }
    // Snapshot currently active non-DAG rooms before tearing down PTYs (unless already running in demo-only mode)
    const activeNonDag: string[] = [];
    for (const [roomId, rt] of this.rooms.entries()) {
      if (
        !roomId.startsWith('dag-') &&
        (rt.machine.isRunActive() || this.ptyManager.get(roomId))
      ) {
        activeNonDag.push(roomId);
      }
    }
    if (activeNonDag.length > 0) {
      const existing = this.db.getSetting<string[]>('last_running_room_ids', []);
      // Only snapshot rooms that are tracked (respecting persistForAutoResume: false for demo rooms)
      const tracked = activeNonDag.filter(
        (id) => !Array.isArray(existing) || existing.includes(id) || !['room-001', 'room-002', 'room-003'].includes(id),
      );
      if (tracked.length > 0) {
        this.db.setSetting('last_running_room_ids', tracked, this.clock.nowIso());
      }
    }
    await this.ptyManager.stopAll(graceMs);
    for (const rt of this.rooms.values()) {
      await this.closeWatcher(rt);
    }
    this.db.close();
  }

  private handlePtyData(roomId: string, runId: string, chunk: string): void {
    const rt = this.rooms.get(roomId);
    if (!rt) return;
    // Ignore stale run callbacks
    if (rt.machine.getState().runId !== runId) return;

    const entry = rt.buffer.append(chunk);
    for (const listener of this.listeners) {
      listener.onTerminalOutput?.({ roomId, runId, entry });
    }

    if (!rt.parser) return;
    const events = rt.parser.ingest(chunk, {
      roomId,
      runId,
      nowIso: () => this.clock.nowIso(),
    });

    for (const ev of events) {
      if (ev.type === 'task_started') {
        rt.hadTaskInRun = true;
        rt.taskCompletedInRun = false;
      } else if (ev.type === 'task_completed') {
        rt.taskCompletedInRun = true;
      }
      // Throttle pure activity heartbeats BEFORE applyAdapterEvent so room.version
      // never increments silently out of sync with WebSocket clients.
      if (ev.type === 'activity' && rt.machine.isPureActivityHeartbeat()) {
        const nowMs = this.clock.nowMs();
        if (nowMs - rt.lastActivityEmitMs < 1500) {
          rt.machine.touchActivityTimestamp();
          continue;
        }
        rt.lastActivityEmitMs = nowMs;
        const tr = rt.machine.applyAdapterEvent(runId, ev);
        if (tr) {
          this.persistAndEmit(rt, tr, false);
        }
        continue;
      }
      const tr = rt.machine.applyAdapterEvent(runId, ev);
      if (tr) {
        this.persistAndEmit(rt, tr, true);
      }
    }
  }

  private handlePtyExit(
    roomId: string,
    runId: string,
    info: { exitCode: number | null; signal: number | null; operatorStopped: boolean },
  ): void {
    const rt = this.rooms.get(roomId);
    if (!rt) return;
    // Ignore stale run callbacks
    if (rt.machine.getState().runId !== runId) return;

    // Flush any remaining partial line in parser before classifying exit
    if (rt.parser) {
      const flushed = rt.parser.flush({
        roomId,
        runId,
        nowIso: () => this.clock.nowIso(),
      });
      for (const ev of flushed) {
        if (ev.type === 'task_started') {
          rt.hadTaskInRun = true;
        } else if (ev.type === 'task_completed') {
          rt.taskCompletedInRun = true;
        }
        const tr = rt.machine.applyAdapterEvent(runId, ev);
        if (tr) {
          this.persistAndEmit(rt, tr);
        }
      }
    }

    const adapter = rt.activeAdapter;
    const outcome = adapter
      ? adapter.classifyExit({
          exitCode: info.exitCode,
          signal: info.signal,
          operatorStopped: info.operatorStopped,
          taskCompleted: rt.taskCompletedInRun,
          hadTask: rt.hadTaskInRun,
        })
      : {
          roomStatus: info.operatorStopped
            ? ('CLOSED' as const)
            : info.exitCode === 0
              ? ('DONE' as const)
              : ('ERROR' as const),
          taskStatus: info.operatorStopped
            ? ('CANCELLED' as const)
            : info.exitCode === 0
              ? ('COMPLETED' as const)
              : ('FAILED' as const),
          reason: info.operatorStopped
            ? 'operator-stopped'
            : `process-exited-${info.exitCode ?? 'null'}`,
        };

    const tr = rt.machine.applyProcessExit(runId, info.exitCode, outcome);
    if (tr) {
      this.persistAndEmit(rt, tr);
    }

    this.db.updateRun({
      runId,
      pid: null,
      status: outcome.roomStatus === 'ERROR' ? 'FAILED' : 'EXITED',
      exitCode: info.exitCode,
      endedAt: this.clock.nowIso(),
      reason: outcome.reason,
    });

    void this.closeWatcher(rt);
    if (!this.shuttingDown) {
      this.persistRunningRoomState(roomId, false);
    }
  }

  private persistAndEmit(
    rt: RoomRuntime,
    record: StateTransitionRecord,
    persistToDb = true,
  ): void {
    const state = rt.machine.getState();
    if (persistToDb) {
      this.db.upsertRoom(state, record.timestamp);
      this.db.recordTransition(record);
    }
    for (const listener of this.listeners) {
      listener.onRoomTransition?.(record, state);
    }
  }

  private async closeWatcher(rt: RoomRuntime): Promise<void> {
    if (rt.watcher) {
      const w = rt.watcher;
      rt.watcher = null;
      await w.close();
    }
  }
}
