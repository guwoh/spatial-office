import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CLAUDE_SAFE_INTERACTIVE_ARGS,
  discoverClaudeCli,
} from '@spatial-office/adapter-claude';
import {
  CODEX_SAFE_INTERACTIVE_ARGS,
  discoverCodexCli,
} from '@spatial-office/adapter-codex';
import {
  discoverGeminiCli,
  GEMINI_SAFE_INTERACTIVE_ARGS,
} from '@spatial-office/adapter-gemini';
import type { CliBinaryDiscovery } from '@spatial-office/agent-sdk';
import { EngineCore } from '../../apps/engine/src/engine.js';

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs: number,
  intervalMs = 50,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return predicate();
}

interface RealCliSmokeRecord {
  id: 'gemini' | 'claude' | 'codex';
  discovery: CliBinaryDiscovery;
  versionPtySmoke: {
    status: 'PASS' | 'SKIPPED' | 'FAIL';
    pid: number | null;
    exitCode: number | null;
    outputBytes: number;
    versionMatched: boolean;
  };
  interactivePtySmoke: {
    status: 'READY' | 'AUTH_REQUIRED' | 'TRUST_PROMPT' | 'RUNNING_TUI' | 'EXITED_EARLY' | 'SKIPPED';
    pid: number | null;
    outputBytes: number;
    observedRoomStatus: string | null;
    observedReason: string | null;
    cleanStopVerified: boolean;
    pidAliveAfterStop: boolean;
  };
  liveInferenceStatus: 'NOT_RUN';
}

describe('P4 Real CLI adapters + safe PTY smoke', () => {
  const cleanupDirs: string[] = [];
  const engines: EngineCore[] = [];

  afterEach(async () => {
    for (const eng of engines.splice(0)) {
      await eng.shutdown(2000);
    }
    for (const dir of cleanupDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('registers mock/shell/gemini/claude/codex with clear fixture vs real-cli distinction', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-p4-reg-'));
    cleanupDirs.push(tmpDir);
    const engine = new EngineCore({
      dbPath: path.join(tmpDir, 'engine.sqlite'),
      allowedWorkspaceRoots: [tmpDir],
    });
    engines.push(engine);

    const adapters = engine.listAdapters();
    const byId = new Map(adapters.map((a) => [a.id, a]));
    expect(byId.get('mock')?.adapterKind).toBe('fixture');
    expect(byId.get('shell')?.adapterKind).toBe('shell');
    expect(byId.get('gemini')?.adapterKind).toBe('real-cli');
    expect(byId.get('claude')?.adapterKind).toBe('real-cli');
    expect(byId.get('codex')?.adapterKind).toBe('real-cli');
  });

  it('rejects forbidden bypass flags and unauthorized cwd before spawning', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-p4-sec-'));
    const allowedWs = path.join(tmpDir, 'allowed');
    fs.mkdirSync(allowedWs, { recursive: true });
    cleanupDirs.push(tmpDir);

    const engine = new EngineCore({
      dbPath: path.join(tmpDir, 'engine.sqlite'),
      allowedWorkspaceRoots: [allowedWs],
      rooms: [
        {
          roomId: 'room-sec',
          agentId: 'sec-01',
          name: 'Security Check',
          adapter: 'gemini',
          position: { x: 0, y: 0 },
        },
      ],
      profiles: [
        {
          profileId: 'bad-gemini-yolo',
          adapter: 'gemini',
          executable: '/bin/echo',
          args: ['--yolo'],
          cwd: allowedWs,
        },
        {
          profileId: 'bad-claude-skip',
          adapter: 'claude',
          executable: '/bin/echo',
          args: ['--dangerously-skip-permissions'],
          cwd: allowedWs,
        },
        {
          profileId: 'bad-codex-bypass',
          adapter: 'codex',
          executable: '/bin/echo',
          args: ['--dangerously-bypass-approvals-and-sandbox'],
          cwd: allowedWs,
        },
        {
          profileId: 'bad-cwd-escape',
          adapter: 'gemini',
          executable: '/bin/echo',
          args: ['--approval-mode', 'default'],
          cwd: tmpDir, // parent of allowedWs -> must be rejected
        },
      ],
    });
    engines.push(engine);

    for (const profileId of [
      'bad-gemini-yolo',
      'bad-claude-skip',
      'bad-codex-bypass',
      'bad-cwd-escape',
    ]) {
      const res = await engine.startRoom({ roomId: 'room-sec', profileId });
      expect(res.ok).toBe(false);
      expect(res.code).toBe('UNAUTHORIZED');
      expect(engine.activeSessionCount()).toBe(0);
      expect(engine.getRoomState('room-sec')?.status).toBe('CLOSED');
    }
  });

  it(
    'discovers installed CLIs and runs safe real-PTY startup + clean stop smoke',
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-p4-real-'));
      const wsDir = path.join(tmpDir, 'workspace');
      fs.mkdirSync(wsDir, { recursive: true });
      cleanupDirs.push(tmpDir);

      const cliSpecs: Array<{
        id: 'gemini' | 'claude' | 'codex';
        discover: () => CliBinaryDiscovery;
        interactiveArgs: readonly string[];
      }> = [
        {
          id: 'gemini',
          discover: () => discoverGeminiCli(),
          interactiveArgs: GEMINI_SAFE_INTERACTIVE_ARGS,
        },
        {
          id: 'claude',
          discover: () => discoverClaudeCli(),
          interactiveArgs: CLAUDE_SAFE_INTERACTIVE_ARGS,
        },
        {
          id: 'codex',
          discover: () => discoverCodexCli(),
          interactiveArgs: CODEX_SAFE_INTERACTIVE_ARGS,
        },
      ];

      const engine = new EngineCore({
        dbPath: path.join(tmpDir, 'engine.sqlite'),
        allowedWorkspaceRoots: [wsDir],
      });
      engines.push(engine);

      const results: RealCliSmokeRecord[] = [];
      let realStartupSuccessCount = 0;

      for (let idx = 0; idx < cliSpecs.length; idx += 1) {
        const spec = cliSpecs[idx]!;
        const discovery = spec.discover();

        if (!discovery.found || !discovery.executablePath) {
          results.push({
            id: spec.id,
            discovery,
            versionPtySmoke: {
              status: 'SKIPPED',
              pid: null,
              exitCode: null,
              outputBytes: 0,
              versionMatched: false,
            },
            interactivePtySmoke: {
              status: 'SKIPPED',
              pid: null,
              outputBytes: 0,
              observedRoomStatus: null,
              observedReason: 'binary-not-found',
              cleanStopVerified: false,
              pidAliveAfterStop: false,
            },
            liveInferenceStatus: 'NOT_RUN',
          });
          continue;
        }

        const roomId = `room-${spec.id}`;
        engine.registerRoom({
          roomId,
          agentId: `${spec.id}-smoke`,
          name: `${spec.id} real CLI`,
          adapter: spec.id,
          position: { x: idx, y: 0 },
        });

        // 1. Safe real-PTY --version launch through EngineCore
        const versionProfileId = `${spec.id}-version`;
        engine.registerProfile({
          profileId: versionProfileId,
          adapter: spec.id,
          executable: discovery.executablePath,
          args: ['--version'],
          cwd: wsDir,
        });

        let versionOutput = '';
        const unsubVer = engine.addListener({
          onTerminalOutput: (ev) => {
            if (ev.roomId === roomId) {
              versionOutput += ev.entry.data;
            }
          },
        });

        const verStart = await engine.startRoom({
          roomId,
          profileId: versionProfileId,
        });
        expect(verStart.ok).toBe(true);
        const verPid = verStart.room?.process.pid ?? null;

        const verExited = await waitFor(
          () => engine.getRoomState(roomId)?.process.status === 'EXITED',
          10_000,
        );
        unsubVer();

        const verState = engine.getRoomState(roomId);
        const verExitCode = verState?.process.exitCode ?? null;
        const versionMatched =
          verExited &&
          verExitCode === 0 &&
          versionOutput.trim().length > 0 &&
          (discovery.version
            ? versionOutput.includes(discovery.version.split(' ')[0] ?? '')
            : true);

        expect(verExited).toBe(true);
        expect(verExitCode).toBe(0);
        expect(versionMatched).toBe(true);

        // 2. Safe interactive real-CLI PTY launch + clean stop (no live LLM prompt, no auth bypass)
        const interactiveProfileId = `${spec.id}-interactive`;
        engine.registerProfile({
          profileId: interactiveProfileId,
          adapter: spec.id,
          executable: discovery.executablePath,
          args: [...spec.interactiveArgs],
          cwd: wsDir,
        });

        let interactiveOutput = '';
        const unsubInt = engine.addListener({
          onTerminalOutput: (ev) => {
            if (ev.roomId === roomId) {
              interactiveOutput += ev.entry.data;
            }
          },
        });

        const intStart = await engine.startRoom({
          roomId,
          profileId: interactiveProfileId,
        });
        expect(intStart.ok).toBe(true);
        const intPid = intStart.room?.process.pid ?? null;
        expect(intPid).not.toBeNull();

        // Wait up to 3.5s for PTY bytes or ready/prompt/exit state
        await waitFor(() => {
          const st = engine.getRoomState(roomId);
          if (!st) return true;
          if (st.process.status === 'EXITED' || st.process.status === 'FAILED') {
            return true;
          }
          if (st.status === 'IDLE' || st.status === 'WAITING_INPUT') {
            return true;
          }
          return interactiveOutput.length >= 40;
        }, 3500);

        const observedState = engine.getRoomState(roomId);
        let interactiveStatus: RealCliSmokeRecord['interactivePtySmoke']['status'] =
          'RUNNING_TUI';
        if (
          observedState?.process.status === 'EXITED' ||
          observedState?.process.status === 'FAILED'
        ) {
          interactiveStatus = 'EXITED_EARLY';
        } else if (observedState?.status === 'WAITING_INPUT') {
          interactiveStatus =
            observedState.statusReason === 'auth-required'
              ? 'AUTH_REQUIRED'
              : 'TRUST_PROMPT';
        } else if (observedState?.status === 'IDLE') {
          interactiveStatus = 'READY';
        }

        // Clean stop if still running
        if (engine.activeSessionCount() > 0) {
          const stopRes = await engine.stopRoom({ roomId, graceMs: 2000 });
          expect(stopRes.ok).toBe(true);
        }
        unsubInt();

        // Wait briefly for OS process cleanup
        if (intPid !== null) {
          await waitFor(() => !isPidAlive(intPid), 2000);
        }
        const aliveAfter = intPid !== null ? isPidAlive(intPid) : false;
        const finalState = engine.getRoomState(roomId);
        const cleanStopVerified = !aliveAfter && engine.activeSessionCount() === 0;

        expect(aliveAfter).toBe(false);
        expect(engine.activeSessionCount()).toBe(0);

        if (versionMatched && cleanStopVerified) {
          realStartupSuccessCount += 1;
        }

        results.push({
          id: spec.id,
          discovery,
          versionPtySmoke: {
            status: versionMatched ? 'PASS' : 'FAIL',
            pid: verPid,
            exitCode: verExitCode,
            outputBytes: Buffer.byteLength(versionOutput, 'utf8'),
            versionMatched,
          },
          interactivePtySmoke: {
            status: interactiveStatus,
            pid: intPid,
            outputBytes: Buffer.byteLength(interactiveOutput, 'utf8'),
            observedRoomStatus: observedState?.status ?? null,
            observedReason: observedState?.statusReason ?? finalState?.statusReason ?? null,
            cleanStopVerified,
            pidAliveAfterStop: aliveAfter,
          },
          liveInferenceStatus: 'NOT_RUN',
        });
      }

      // Acceptance A15: at least one installed real CLI must launch under actual PTY and stop cleanly
      expect(realStartupSuccessCount).toBeGreaterThanOrEqual(1);

      // Optional machine-readable handoff for check-p4.mjs
      const outPath = process.env.P4_SMOKE_OUT;
      if (outPath) {
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(
          outPath,
          `${JSON.stringify(
            {
              realStartupSuccessCount,
              clis: results,
            },
            null,
            2,
          )}\n`,
          'utf8',
        );
      }
    },
    45_000,
  );
});
