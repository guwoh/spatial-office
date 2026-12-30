import type {
  AdapterEvidenceEvent,
  AdapterExitOutcome,
} from '@spatial-office/agent-sdk';
import type {
  Position,
  RoomPatchChanges,
  RoomPatchPayload,
  RoomState,
} from '@spatial-office/protocol';

export interface Clock {
  nowMs(): number;
  nowIso(): string;
}

export const systemClock: Clock = {
  nowMs: () => Date.now(),
  nowIso: () => new Date().toISOString(),
};

export interface StateTransitionRecord {
  roomId: string;
  runId: string | null;
  fromStatus: RoomState['status'];
  toStatus: RoomState['status'];
  reason: string;
  source: string;
  version: number;
  timestamp: string;
  patch: RoomPatchPayload;
}

export interface RoomInitConfig {
  roomId: string;
  agentId: string;
  name: string;
  adapter: string;
  position: Position;
  cwd?: string | null;
  floorKey?: string | null;
  launchArgs?: string[];
  defaultProfileId?: string | null;
}

export interface StallPolicy {
  suspectAfterMs: number;
  staleAfterMs: number;
}

export const DEFAULT_STALL_POLICY: StallPolicy = {
  suspectAfterMs: 60_000,
  staleAfterMs: 180_000,
};

function cloneRoomState(state: RoomState): RoomState {
  return {
    ...state,
    process: { ...state.process },
    task: { ...state.task },
    activity: { ...state.activity },
    pendingInput: state.pendingInput
      ? { ...state.pendingInput, options: [...state.pendingInput.options] }
      : null,
    position: { ...state.position },
  };
}

/**
 * Deterministic serial state machine for a single Room.
 * Strictly separates process status, task status, and room status.
 * Ignores stale runId callbacks. Never calls an LLM.
 */
export class RoomStateMachine {
  private state: RoomState;
  private readonly clock: Clock;
  private consumedPromptIds = new Set<string>();
  private awaitingResumeAfterPromptId: string | null = null;
  private lastActivityMs: number | null = null;

  constructor(initial: RoomInitConfig | RoomState, clock: Clock = systemClock) {
    this.clock = clock;
    if ('version' in initial) {
      this.state = cloneRoomState(initial);
    } else {
      this.state = {
        roomId: initial.roomId,
        agentId: initial.agentId,
        runId: null,
        name: initial.name,
        adapter: initial.adapter,
        ...(initial.cwd !== undefined ? { cwd: initial.cwd } : {}),
        ...(initial.floorKey !== undefined ? { floorKey: initial.floorKey } : {}),
        ...(initial.launchArgs !== undefined
          ? { launchArgs: [...initial.launchArgs] }
          : {}),
        ...(initial.defaultProfileId !== undefined
          ? { defaultProfileId: initial.defaultProfileId }
          : {}),
        version: 0,
        status: 'CLOSED',
        statusReason: 'initialized',
        process: {
          pid: null,
          status: 'STOPPED',
          startedAt: null,
          exitCode: null,
        },
        task: {
          id: null,
          name: null,
          status: 'NONE',
          startedAt: null,
          progress: null,
        },
        activity: {
          lastOutputAt: null,
          lastFileChangeAt: null,
          lastHeartbeatAt: null,
          filesChanged: 0,
          stallSuspected: false,
        },
        pendingInput: null,
        position: { ...initial.position },
      };
    }
  }

  getState(): RoomState {
    return cloneRoomState(this.state);
  }

  getLastActivityMs(): number | null {
    return this.lastActivityMs;
  }

  isRunActive(): boolean {
    return (
      this.state.runId !== null &&
      (this.state.process.status === 'STARTING' ||
        this.state.process.status === 'RUNNING')
    );
  }

  /**
   * Returns true when an incoming 'activity' event will NOT transition room.status
   * or clear pendingInput (i.e. pure output heartbeat).
   */
  isPureActivityHeartbeat(): boolean {
    return (
      this.state.status !== 'STALLED' &&
      this.state.status !== 'STARTING' &&
      this.awaitingResumeAfterPromptId === null
    );
  }

  /**
   * Refresh lastOutputAt in memory for stall detection without incrementing
   * room.version or triggering a WebSocket patch.
   */
  touchActivityTimestamp(): void {
    const nowIso = this.clock.nowIso();
    this.state.activity = {
      ...this.state.activity,
      lastOutputAt: nowIso,
      stallSuspected: false,
    };
  }

  /**
   * Transition CLOSED/DONE/ERROR -> STARTING for a new runId.
   */
  beginStart(runId: string, adapter?: string): StateTransitionRecord {
    const nowIso = this.clock.nowIso();
    this.consumedPromptIds.clear();
    this.awaitingResumeAfterPromptId = null;
    this.lastActivityMs = this.clock.nowMs();

    const changes: RoomPatchChanges = {
      runId,
      ...(adapter ? { adapter } : {}),
      status: 'STARTING',
      statusReason: 'process-starting',
      process: {
        pid: null,
        status: 'STARTING',
        startedAt: nowIso,
        exitCode: null,
      },
      task: {
        id: null,
        name: null,
        status: 'NONE',
        startedAt: null,
        progress: null,
      },
      activity: {
        lastOutputAt: null,
        lastFileChangeAt: null,
        lastHeartbeatAt: null,
        filesChanged: 0,
        stallSuspected: false,
      },
      pendingInput: null,
    };

    return this.applyChanges(changes, 'process-starting', 'engine:lifecycle');
  }

  /**
   * Record successful OS spawn with PID.
   */
  markSpawned(runId: string, pid: number, startedAt?: string): StateTransitionRecord | null {
    if (this.state.runId !== runId) return null;
    this.lastActivityMs = this.clock.nowMs();

    const changes: RoomPatchChanges = {
      process: {
        pid,
        status: 'RUNNING',
        startedAt: startedAt ?? this.state.process.startedAt ?? this.clock.nowIso(),
        exitCode: null,
      },
    };
    return this.applyChanges(changes, 'process-running', 'engine:pty');
  }

  /**
   * Record spawn failure before process started.
   */
  markSpawnFailed(runId: string, reason: string): StateTransitionRecord | null {
    if (this.state.runId !== runId) return null;
    const changes: RoomPatchChanges = {
      status: 'ERROR',
      statusReason: reason.slice(0, 256),
      process: {
        pid: null,
        status: 'FAILED',
        startedAt: this.state.process.startedAt,
        exitCode: null,
      },
      task: {
        ...this.state.task,
        status: this.state.task.id ? 'FAILED' : 'NONE',
      },
      pendingInput: null,
    };
    return this.applyChanges(changes, reason, 'engine:pty');
  }

  /**
   * Apply a typed evidence event emitted by the adapter parser for `runId`.
   * Ignores events from stale runIds.
   */
  applyAdapterEvent(
    runId: string,
    event: AdapterEvidenceEvent,
  ): StateTransitionRecord | null {
    if (this.state.runId !== runId) return null;
    if (
      this.state.process.status === 'EXITED' ||
      this.state.process.status === 'FAILED' ||
      this.state.process.status === 'STOPPED'
    ) {
      return null;
    }

    const nowIso = this.clock.nowIso();
    const nowMs = this.clock.nowMs();
    this.lastActivityMs = nowMs;

    const baseActivity = {
      ...this.state.activity,
      lastOutputAt: nowIso,
      stallSuspected: false,
    };

    switch (event.type) {
      case 'ready': {
        const changes: RoomPatchChanges = {
          activity: baseActivity,
        };
        if (this.state.status === 'STARTING') {
          changes.status = 'IDLE';
          changes.statusReason = event.reason;
        }
        return this.applyChanges(changes, event.reason, event.source);
      }

      case 'idle': {
        // Spec: "Idle prompt after success must not immediately erase DONE; next task resets."
        const preserveDone = this.state.status === 'DONE';
        const changes: RoomPatchChanges = {
          activity: baseActivity,
          ...(preserveDone
            ? {}
            : {
                status: 'IDLE',
                statusReason: event.reason,
              }),
        };
        return this.applyChanges(
          changes,
          preserveDone ? 'done-preserved-on-idle' : event.reason,
          event.source,
        );
      }

      case 'task_started': {
        this.awaitingResumeAfterPromptId = null;
        const changes: RoomPatchChanges = {
          status: 'WORKING',
          statusReason: event.reason,
          task: {
            id: event.taskId,
            name: event.taskName,
            status: 'RUNNING',
            startedAt: nowIso,
            progress: null,
          },
          activity: baseActivity,
          pendingInput: null,
        };
        return this.applyChanges(changes, event.reason, event.source);
      }

      case 'progress': {
        const nextStatus =
          this.state.status === 'WAITING_INPUT' && !this.awaitingResumeAfterPromptId
            ? 'WAITING_INPUT'
            : 'WORKING';
        const clearedPending =
          this.awaitingResumeAfterPromptId !== null ? null : this.state.pendingInput;
        if (this.awaitingResumeAfterPromptId !== null) {
          this.awaitingResumeAfterPromptId = null;
        }
        const changes: RoomPatchChanges = {
          status: nextStatus,
          statusReason: 'progress-update',
          task: {
            ...this.state.task,
            status: nextStatus === 'WAITING_INPUT' ? 'WAITING_INPUT' : 'RUNNING',
            progress: event.progress,
          },
          activity: baseActivity,
          ...(clearedPending !== this.state.pendingInput
            ? { pendingInput: clearedPending }
            : {}),
        };
        return this.applyChanges(changes, 'progress-update', event.source);
      }

      case 'heartbeat': {
        const recoveredFromStall = this.state.status === 'STALLED';
        const changes: RoomPatchChanges = {
          activity: {
            ...this.state.activity,
            lastHeartbeatAt: nowIso,
            stallSuspected: false,
          },
          ...(recoveredFromStall
            ? {
                status: 'WORKING',
                statusReason: 'stall-recovered-heartbeat',
              }
            : {}),
        };
        return this.applyChanges(
          changes,
          recoveredFromStall ? 'stall-recovered-heartbeat' : 'heartbeat',
          event.source,
        );
      }

      case 'activity': {
        const recoveredFromStall = this.state.status === 'STALLED';
        const resumedAfterPrompt = this.awaitingResumeAfterPromptId !== null;
        if (resumedAfterPrompt) {
          this.awaitingResumeAfterPromptId = null;
        }

        const changes: RoomPatchChanges = {
          activity: baseActivity,
        };

        if (recoveredFromStall) {
          changes.status = 'WORKING';
          changes.statusReason = 'stall-recovered-output';
        } else if (resumedAfterPrompt) {
          changes.status = 'WORKING';
          changes.statusReason = 'resumed-after-prompt';
          changes.pendingInput = null;
          changes.task = {
            ...this.state.task,
            status: this.state.task.id ? 'RUNNING' : this.state.task.status,
          };
        } else if (this.state.status === 'STARTING') {
          changes.status = 'IDLE';
          changes.statusReason = 'initial-output';
        }

        return this.applyChanges(
          changes,
          changes.statusReason ?? 'activity',
          event.source,
        );
      }

      case 'prompt_detected': {
        this.awaitingResumeAfterPromptId = null;
        const changes: RoomPatchChanges = {
          status: 'WAITING_INPUT',
          statusReason: event.reason,
          task: {
            ...this.state.task,
            status: this.state.task.id ? 'WAITING_INPUT' : this.state.task.status,
          },
          activity: baseActivity,
          pendingInput: {
            id: event.prompt.id,
            kind: event.prompt.kind,
            message: event.prompt.message,
            options: [...event.prompt.options],
            detectedAt: nowIso,
          },
        };
        return this.applyChanges(changes, event.reason, event.source);
      }

      case 'prompt_resolved': {
        this.awaitingResumeAfterPromptId = null;
        const changes: RoomPatchChanges = {
          status: event.accepted ? 'WORKING' : 'WORKING',
          statusReason: event.reason,
          task: {
            ...this.state.task,
            status: this.state.task.id ? 'RUNNING' : this.state.task.status,
          },
          activity: baseActivity,
          pendingInput: null,
        };
        return this.applyChanges(changes, event.reason, event.source);
      }

      case 'task_completed': {
        this.awaitingResumeAfterPromptId = null;
        const changes: RoomPatchChanges = {
          status: 'DONE',
          statusReason: event.reason,
          task: {
            ...this.state.task,
            status: 'COMPLETED',
            progress: this.state.task.progress !== null ? 100 : null,
          },
          activity: baseActivity,
          pendingInput: null,
        };
        return this.applyChanges(changes, event.reason, event.source);
      }

      case 'task_failed': {
        this.awaitingResumeAfterPromptId = null;
        const changes: RoomPatchChanges = {
          status: 'ERROR',
          statusReason: event.reason,
          task: {
            ...this.state.task,
            status: this.state.task.id ? 'FAILED' : 'NONE',
          },
          activity: baseActivity,
          pendingInput: null,
        };
        return this.applyChanges(changes, event.reason, event.source);
      }
    }
  }

  /**
   * Validate and mark a prompt response as sent.
   * Per docs/PROTOCOL.md:
   * - Check room/run/promptId/expectedVersion and option in current snapshot exactly.
   * - Consumed once.
   * - Wait for actual output or adapter signal before confirming WORKING.
   */
  validateAndMarkPromptResponse(params: {
    runId: string;
    promptId: string;
    option: string;
    expectedVersion: number;
  }):
    | { ok: true; prompt: NonNullable<RoomState['pendingInput']> }
    | {
        ok: false;
        code:
          | 'STALE_RUN'
          | 'STALE_VERSION'
          | 'STALE_PROMPT'
          | 'INVALID_OPTION'
          | 'UNSUPPORTED';
        message: string;
      } {
    if (this.state.runId !== params.runId) {
      return {
        ok: false,
        code: 'STALE_RUN',
        message: `Run mismatch: expected ${this.state.runId ?? 'none'}, got ${params.runId}`,
      };
    }
    if (this.state.version !== params.expectedVersion) {
      return {
        ok: false,
        code: 'STALE_VERSION',
        message: `Version mismatch: expected ${this.state.version}, got ${params.expectedVersion}`,
      };
    }
    const pending = this.state.pendingInput;
    if (
      !pending ||
      pending.id !== params.promptId ||
      this.consumedPromptIds.has(params.promptId)
    ) {
      return {
        ok: false,
        code: 'STALE_PROMPT',
        message: `Prompt ${params.promptId} is not active or already consumed`,
      };
    }
    if (pending.kind === 'UNKNOWN' || pending.options.length === 0) {
      return {
        ok: false,
        code: 'UNSUPPORTED',
        message: 'Unknown prompts must be answered manually in the terminal',
      };
    }
    if (!pending.options.includes(params.option)) {
      return {
        ok: false,
        code: 'INVALID_OPTION',
        message: `Option "${params.option}" is not in allowed options [${pending.options.join(', ')}]`,
      };
    }

    // Consume once; do NOT immediately flip room status to WORKING until output/adapter confirms
    this.consumedPromptIds.add(params.promptId);
    this.awaitingResumeAfterPromptId = params.promptId;
    return { ok: true, prompt: { ...pending, options: [...pending.options] } };
  }

  /**
   * Mark an active prompt (including UNKNOWN prompts with no structured options)
   * as manually answered via raw terminal input so subsequent output resumes WORKING/IDLE.
   */
  markManualPromptAnswered(runId: string): boolean {
    if (this.state.runId !== runId || !this.state.pendingInput) return false;
    const promptId = this.state.pendingInput.id;
    this.consumedPromptIds.add(promptId);
    this.awaitingResumeAfterPromptId = promptId;
    return true;
  }

  /**
   * Record debounced filesystem change activity in the room's workspace.
   * Clears stall suspicion if active.
   */
  recordFileChange(count = 1): StateTransitionRecord | null {
    if (!this.isRunActive()) return null;
    const nowIso = this.clock.nowIso();
    this.lastActivityMs = this.clock.nowMs();
    const recoveredFromStall = this.state.status === 'STALLED';

    const changes: RoomPatchChanges = {
      activity: {
        ...this.state.activity,
        lastFileChangeAt: nowIso,
        filesChanged: this.state.activity.filesChanged + count,
        stallSuspected: false,
      },
      ...(recoveredFromStall
        ? {
            status: 'WORKING',
            statusReason: 'stall-recovered-file-change',
          }
        : {}),
    };

    return this.applyChanges(
      changes,
      recoveredFromStall ? 'stall-recovered-file-change' : 'workspace-file-change',
      'engine:fs-watcher',
    );
  }

  /**
   * Evaluate stall suspicion deterministically based on elapsed inactivity and adapter capabilities.
   * Rules (docs/ARCHITECTURE.md):
   * - Only active tasks (status === 'WORKING' or 'STALLED') with no pending prompt.
   * - Quiet remote inference (quietInferenceExpected) requires staleAfterMs, never auto-fails.
   * - Never kills the process. Reversible when renewed evidence arrives.
   */
  evaluateStall(params: {
    policy?: StallPolicy;
    quietInferenceExpected?: boolean;
    hasExternalActivity?: boolean;
  }): StateTransitionRecord | null {
    const policy = params.policy ?? DEFAULT_STALL_POLICY;
    if (!this.isRunActive()) return null;
    if (this.state.pendingInput !== null) return null;
    if (this.state.status !== 'WORKING' && this.state.status !== 'STALLED') {
      return null;
    }

    if (params.hasExternalActivity) {
      this.lastActivityMs = this.clock.nowMs();
      if (this.state.status === 'STALLED' || this.state.activity.stallSuspected) {
        return this.applyChanges(
          {
            status: 'WORKING',
            statusReason: 'stall-recovered-activity',
            activity: {
              ...this.state.activity,
              stallSuspected: false,
            },
          },
          'stall-recovered-activity',
          'engine:stall-detector',
        );
      }
      return null;
    }

    const lastMs = this.lastActivityMs;
    if (lastMs === null) return null;
    const silentMs = this.clock.nowMs() - lastMs;

    // Quiet inference gets the longer staleAfterMs threshold before marking STALLED
    const stallThresholdMs = params.quietInferenceExpected
      ? policy.staleAfterMs
      : policy.suspectAfterMs;

    if (silentMs >= stallThresholdMs && this.state.status !== 'STALLED') {
      const reason =
        silentMs >= policy.staleAfterMs
          ? `suspected-stall-stale-${Math.floor(silentMs)}ms`
          : `suspected-stall-silent-${Math.floor(silentMs)}ms`;
      return this.applyChanges(
        {
          status: 'STALLED',
          statusReason: reason,
          activity: {
            ...this.state.activity,
            stallSuspected: true,
          },
        },
        reason,
        'engine:stall-detector',
      );
    }

    return null;
  }

  /**
   * Apply process exit for `runId`. Stale runIds are ignored.
   */
  applyProcessExit(
    runId: string,
    exitCode: number | null,
    outcome: AdapterExitOutcome,
  ): StateTransitionRecord | null {
    if (this.state.runId !== runId) return null;
    this.awaitingResumeAfterPromptId = null;

    const processStatus =
      outcome.roomStatus === 'ERROR' && exitCode !== 0 ? 'FAILED' : 'EXITED';

    const changes: RoomPatchChanges = {
      status: outcome.roomStatus,
      statusReason: outcome.reason,
      process: {
        pid: null,
        status: processStatus,
        startedAt: this.state.process.startedAt,
        exitCode,
      },
      task: {
        ...this.state.task,
        status: outcome.taskStatus,
      },
      activity: {
        ...this.state.activity,
        stallSuspected: false,
      },
      pendingInput: null,
    };

    return this.applyChanges(changes, outcome.reason, 'engine:pty-exit');
  }

  /**
   * Update mutable room metadata when the room is not actively running.
   */
  updateMetadata(params: {
    name?: string;
    adapter?: string;
    cwd?: string | null;
    floorKey?: string | null;
    launchArgs?: string[];
    defaultProfileId?: string | null;
    position?: Position;
  }): StateTransitionRecord {
    const changes: RoomPatchChanges = {};
    if (params.name !== undefined && params.name !== this.state.name) {
      changes.name = params.name;
    }
    if (params.adapter !== undefined && params.adapter !== this.state.adapter) {
      changes.adapter = params.adapter;
    }
    if (params.cwd !== undefined && params.cwd !== this.state.cwd) {
      changes.cwd = params.cwd;
    }
    if (params.floorKey !== undefined && params.floorKey !== this.state.floorKey) {
      changes.floorKey = params.floorKey;
    }
    if (
      params.launchArgs !== undefined &&
      JSON.stringify(params.launchArgs) !== JSON.stringify(this.state.launchArgs ?? [])
    ) {
      changes.launchArgs = [...params.launchArgs];
    }
    if (
      params.defaultProfileId !== undefined &&
      params.defaultProfileId !== this.state.defaultProfileId
    ) {
      changes.defaultProfileId = params.defaultProfileId;
    }
    if (
      params.position !== undefined &&
      (params.position.x !== this.state.position.x ||
        params.position.y !== this.state.position.y)
    ) {
      changes.position = { ...params.position };
    }
    return this.applyChanges(changes, 'room-metadata-updated', 'engine:crud');
  }

  /**
   * Mark a stale persisted session as interrupted/CLOSED during engine boot recovery.
   */
  markInterruptedOnBoot(reason = 'engine-restart-interrupted'): StateTransitionRecord {
    this.awaitingResumeAfterPromptId = null;
    this.consumedPromptIds.clear();

    const changes: RoomPatchChanges = {
      status: 'CLOSED',
      statusReason: reason,
      process: {
        pid: null,
        status: 'STOPPED',
        startedAt: this.state.process.startedAt,
        exitCode: this.state.process.exitCode,
      },
      task: {
        ...this.state.task,
        status:
          this.state.task.status === 'RUNNING' ||
          this.state.task.status === 'WAITING_INPUT' ||
          this.state.task.status === 'QUEUED'
            ? 'INTERRUPTED'
            : this.state.task.status,
      },
      activity: {
        ...this.state.activity,
        stallSuspected: false,
      },
      pendingInput: null,
    };

    return this.applyChanges(changes, reason, 'engine:boot-recovery');
  }

  private applyChanges(
    changes: RoomPatchChanges,
    reason: string,
    source: string,
  ): StateTransitionRecord {
    const baseVersion = this.state.version;
    const nextVersion = baseVersion + 1;
    const fromStatus = this.state.status;

    const next: RoomState = {
      ...this.state,
      version: nextVersion,
      ...(changes.runId !== undefined ? { runId: changes.runId } : {}),
      ...(changes.name !== undefined ? { name: changes.name } : {}),
      ...(changes.adapter !== undefined ? { adapter: changes.adapter } : {}),
      ...(changes.cwd !== undefined ? { cwd: changes.cwd } : {}),
      ...(changes.floorKey !== undefined ? { floorKey: changes.floorKey } : {}),
      ...(changes.launchArgs !== undefined
        ? { launchArgs: [...changes.launchArgs] }
        : {}),
      ...(changes.defaultProfileId !== undefined
        ? { defaultProfileId: changes.defaultProfileId }
        : {}),
      ...(changes.status !== undefined ? { status: changes.status } : {}),
      ...(changes.statusReason !== undefined
        ? { statusReason: changes.statusReason }
        : {}),
      ...(changes.process !== undefined ? { process: { ...changes.process } } : {}),
      ...(changes.task !== undefined ? { task: { ...changes.task } } : {}),
      ...(changes.activity !== undefined
        ? { activity: { ...changes.activity } }
        : {}),
      ...(changes.pendingInput !== undefined
        ? {
            pendingInput: changes.pendingInput
              ? {
                  ...changes.pendingInput,
                  options: [...changes.pendingInput.options],
                }
              : null,
          }
        : {}),
      ...(changes.position !== undefined
        ? { position: { ...changes.position } }
        : {}),
    };

    this.state = next;
    const timestamp = this.clock.nowIso();

    return {
      roomId: next.roomId,
      runId: next.runId,
      fromStatus,
      toStatus: next.status,
      reason,
      source,
      version: nextVersion,
      timestamp,
      patch: {
        baseVersion,
        version: nextVersion,
        changes,
      },
    };
  }
}
