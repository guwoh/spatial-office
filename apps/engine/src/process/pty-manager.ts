import * as pty from 'node-pty';
import fs from 'node:fs';
import path from 'node:path';
import type { LaunchSpec } from '@spatial-office/agent-sdk';
import {
  captureProcessIdentity,
  hasLiveProcessesInOwnedGroup,
  signalOwnedProcess,
  type ProcessIdentity,
} from './process-identity.js';

export interface ManagedPtyCallbacks {
  onData: (runId: string, chunk: string) => void;
  onExit: (
    runId: string,
    info: { exitCode: number | null; signal: number | null; operatorStopped: boolean },
  ) => void;
}

export interface ManagedPtySession {
  readonly roomId: string;
  readonly runId: string;
  readonly pid: number;
  readonly identity: ProcessIdentity;
  readonly startedAt: string;
  readonly isExited: () => boolean;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  stop(graceMs?: number): Promise<void>;
}

/**
 * Validate that targetCwd resolves inside at least one explicitly allowed workspace root.
 * Uses fs.realpathSync where available to prevent symlink escapes.
 */
export function validateAllowedCwd(
  targetCwd: string,
  allowedRoots: readonly string[],
): string {
  if (allowedRoots.length === 0) {
    throw new Error('No allowed workspace roots configured');
  }
  const resolvedTarget = fs.existsSync(targetCwd)
    ? fs.realpathSync(targetCwd)
    : path.resolve(targetCwd);

  for (const root of allowedRoots) {
    const resolvedRoot = fs.existsSync(root)
      ? fs.realpathSync(root)
      : path.resolve(root);
    const cmpRoot = process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
    const cmpTarget = process.platform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget;
    const rel = path.relative(cmpRoot, cmpTarget);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      return resolvedTarget;
    }
  }

  throw new Error(`Workspace path is outside allowed roots: ${targetCwd}`);
}

export class PtyManager {
  private readonly sessions = new Map<string, ManagedPtySession>();
  private readonly defaultGraceMs: number;

  constructor(options: { defaultGraceMs?: number } = {}) {
    this.defaultGraceMs = options.defaultGraceMs ?? 1500;
  }

  spawn(
    roomId: string,
    runId: string,
    spec: LaunchSpec,
    callbacks: ManagedPtyCallbacks,
    nowIso: () => string = () => new Date().toISOString(),
  ): ManagedPtySession {
    if (this.sessions.has(roomId)) {
      throw new Error(`Room ${roomId} already has an active PTY session`);
    }

    const term = pty.spawn(spec.executable, spec.args, {
      name: 'xterm-256color',
      cols: spec.cols,
      rows: spec.rows,
      cwd: spec.cwd,
      env: spec.env,
    });

    const pid = term.pid;
    const identity = captureProcessIdentity(pid);
    const startedAt = nowIso();
    let exited = false;
    let operatorStopped = false;
    let stopPromise: Promise<void> | null = null;
    let resolveExit!: () => void;
    const exitDone = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });

    const dataDisposable = term.onData((chunk) => {
      if (exited) return;
      callbacks.onData(runId, chunk);
    });

    const exitDisposable = term.onExit((event) => {
      if (exited) return;
      exited = true;
      dataDisposable.dispose();
      exitDisposable.dispose();
      if (this.sessions.get(roomId)?.runId === runId) {
        this.sessions.delete(roomId);
      }
      resolveExit();
      callbacks.onExit(runId, {
        exitCode: typeof event.exitCode === 'number' ? event.exitCode : null,
        signal: typeof event.signal === 'number' ? event.signal : null,
        operatorStopped,
      });
    });

    const session: ManagedPtySession = {
      roomId,
      runId,
      pid,
      identity,
      startedAt,
      isExited: () => exited,
      write(data: string) {
        if (exited) {
          throw new Error(`Cannot write to exited PTY for room ${roomId} run ${runId}`);
        }
        term.write(data);
      },
      resize(cols: number, rows: number) {
        if (exited) return;
        term.resize(cols, rows);
      },
      stop: async (graceMs = this.defaultGraceMs) => {
        if (stopPromise) return stopPromise;
        stopPromise = (async () => {
          operatorStopped = true;
          if (!exited) {
            if (process.platform === 'win32') {
              try {
                term.kill();
              } catch {
                // Ignore if already exiting
              }
            }
            signalOwnedProcess(identity, 'SIGTERM');
            const deadline = Date.now() + graceMs;
            while (!exited && Date.now() < deadline) {
              await Promise.race([
                exitDone,
                new Promise((r) => setTimeout(r, 30)),
              ]);
            }
            if (!exited) {
              signalOwnedProcess(identity, 'SIGKILL');
              await Promise.race([
                exitDone,
                new Promise((r) => setTimeout(r, 500)),
              ]);
            }
          }
          // Ensure any lingering children in the owned process group are terminated
          if (hasLiveProcessesInOwnedGroup(identity)) {
            signalOwnedProcess(identity, 'SIGKILL');
            const groupDeadline = Date.now() + 500;
            while (
              hasLiveProcessesInOwnedGroup(identity) &&
              Date.now() < groupDeadline
            ) {
              await new Promise((r) => setTimeout(r, 25));
            }
          }
        })();
        return stopPromise;
      },
    };

    this.sessions.set(roomId, session);
    return session;
  }

  get(roomId: string): ManagedPtySession | undefined {
    return this.sessions.get(roomId);
  }

  activeCount(): number {
    return this.sessions.size;
  }

  async stopAll(graceMs?: number): Promise<void> {
    const active = Array.from(this.sessions.values());
    await Promise.all(active.map((s) => s.stop(graceMs)));
  }
}
