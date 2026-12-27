import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { EngineCore } from '@spatial-office/engine';
import type { RoomState } from '@spatial-office/protocol';
import type { AgentProfileConfig } from '@spatial-office/agent-sdk';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const MOCK_AGENT = path.join(ROOT, 'fixtures/agents/mock-agent.mjs');

const activeEngines: EngineCore[] = [];
const tempDirs: string[] = [];

function createTempSandbox(): {
  root: string;
  dbPath: string;
  ws1: string;
  ws2: string;
  ws3: string;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spatial-as-p1-'));
  tempDirs.push(root);
  const ws1 = path.join(root, 'ws-room-1');
  const ws2 = path.join(root, 'ws-room-2');
  const ws3 = path.join(root, 'ws-room-3');
  fs.mkdirSync(ws1, { recursive: true });
  fs.mkdirSync(ws2, { recursive: true });
  fs.mkdirSync(ws3, { recursive: true });
  return {
    root,
    dbPath: path.join(root, 'state', 'engine.sqlite'),
    ws1,
    ws2,
    ws3,
  };
}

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
  timeoutMs = 8000,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

afterEach(async () => {
  while (activeEngines.length > 0) {
    const engine = activeEngines.pop()!;
    await engine.shutdown(1000);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('P1 EngineCore real PTY integration (A03-A08)', () => {
  it(
    'runs 3 concurrent independent real PTY rooms (idle, working, waiting-input) with distinct PIDs/runIds and safe prompt approval (A03, A04, A06)',
    async () => {
    const sb = createTempSandbox();
    const profiles: AgentProfileConfig[] = [
      {
        profileId: 'mock-idle',
        adapter: 'mock',
        executable: process.execPath,
        args: [MOCK_AGENT, '--mode', 'idle', '--task', 'idle-room'],
        cwd: sb.ws1,
      },
      {
        profileId: 'mock-work-alive',
        adapter: 'mock',
        executable: process.execPath,
        args: [
          MOCK_AGENT,
          '--mode',
          'work',
          '--step-ms',
          '60',
          '--steps',
          '3',
          '--task',
          'build-app',
          '--stay-alive',
        ],
        cwd: sb.ws2,
      },
      {
        profileId: 'mock-prompt',
        adapter: 'mock',
        executable: process.execPath,
        args: [
          MOCK_AGENT,
          '--mode',
          'prompt',
          '--step-ms',
          '30',
          '--task',
          'deploy-check',
          '--prompt-id',
          'prompt-p1-01',
        ],
        cwd: sb.ws3,
      },
    ];

    const engine = new EngineCore({
      dbPath: sb.dbPath,
      allowedWorkspaceRoots: [sb.root],
      profiles,
      rooms: [
        {
          roomId: 'room-1',
          agentId: 'agent-1',
          name: 'Idle Desk',
          adapter: 'mock',
          position: { x: 0, y: 0 },
        },
        {
          roomId: 'room-2',
          agentId: 'agent-2',
          name: 'Work Desk',
          adapter: 'mock',
          position: { x: 1, y: 0 },
        },
        {
          roomId: 'room-3',
          agentId: 'agent-3',
          name: 'Review Desk',
          adapter: 'mock',
          position: { x: 2, y: 0 },
        },
      ],
      maxConcurrentSessions: 3,
      watcherDebounceMs: 50,
    });
    activeEngines.push(engine);

    const [r1, r2, r3] = await Promise.all([
      engine.startRoom({ roomId: 'room-1', profileId: 'mock-idle' }),
      engine.startRoom({ roomId: 'room-2', profileId: 'mock-work-alive' }),
      engine.startRoom({ roomId: 'room-3', profileId: 'mock-prompt' }),
    ]);

    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(r3.ok).toBe(true);
    expect(engine.activeSessionCount()).toBe(3);

    // Distinct PIDs and runIds across all 3 rooms
    const pids = new Set([
      r1.room?.process.pid,
      r2.room?.process.pid,
      r3.room?.process.pid,
    ]);
    const runIds = new Set([
      r1.room?.runId,
      r2.room?.runId,
      r3.room?.runId,
    ]);
    expect(pids.size).toBe(3);
    expect(runIds.size).toBe(3);
    for (const pid of pids) {
      expect(typeof pid).toBe('number');
      expect(isPidAlive(pid!)).toBe(true);
    }

    // Duplicate start on active room is rejected safely
    const dup = await engine.startRoom({
      roomId: 'room-1',
      profileId: 'mock-idle',
    });
    expect(dup.ok).toBe(false);
    expect(dup.code).toBe('ALREADY_RUNNING');

    // Wait for distinct live room states: room-1 IDLE, room-2 DONE (while still alive!), room-3 WAITING_INPUT
    await waitFor(
      () => engine.getRoomState('room-1')?.status === 'IDLE',
      5000,
      'room-1 IDLE',
    );
    await waitFor(
      () => engine.getRoomState('room-3')?.status === 'WAITING_INPUT',
      5000,
      'room-3 WAITING_INPUT',
    );
    await waitFor(
      () => engine.getRoomState('room-2')?.status === 'DONE',
      5000,
      'room-2 DONE',
    );

    // room-2 achieved DONE while its process remained RUNNING (idle prompt after DONE did not erase DONE!)
    const room2State = engine.getRoomState('room-2')!;
    expect(room2State.status).toBe('DONE');
    expect(room2State.process.status).toBe('RUNNING');
    expect(room2State.task.status).toBe('COMPLETED');
    expect(room2State.task.progress).toBe(100);

    // room-3 is WAITING_INPUT — verify NO auto-approval occurred
    const room3Waiting = engine.getRoomState('room-3')!;
    expect(room3Waiting.status).toBe('WAITING_INPUT');
    expect(room3Waiting.pendingInput?.id).toBe('prompt-p1-01');
    expect(room3Waiting.pendingInput?.options).toEqual(['yes', 'no']);

    // Invalid option / stale run / stale version rejected
    expect(
      engine.respondPrompt({
        roomId: 'room-3',
        runId: 'wrong-run',
        promptId: 'prompt-p1-01',
        option: 'yes',
        expectedVersion: room3Waiting.version,
      }),
    ).toMatchObject({ ok: false, code: 'STALE_RUN' });

    expect(
      engine.respondPrompt({
        roomId: 'room-3',
        runId: room3Waiting.runId!,
        promptId: 'prompt-p1-01',
        option: 'yolo',
        expectedVersion: room3Waiting.version,
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_OPTION' });

    // Valid explicit prompt approval -> room-3 completes cleanly
    const approveRes = engine.respondPrompt({
      roomId: 'room-3',
      runId: room3Waiting.runId!,
      promptId: 'prompt-p1-01',
      option: 'yes',
      expectedVersion: room3Waiting.version,
    });
    expect(approveRes.ok).toBe(true);

    // Duplicate response on already-consumed prompt rejected
    const dupApprove = engine.respondPrompt({
      roomId: 'room-3',
      runId: room3Waiting.runId!,
      promptId: 'prompt-p1-01',
      option: 'yes',
      expectedVersion: room3Waiting.version,
    });
    expect(dupApprove.ok).toBe(false);

    await waitFor(
      () =>
        engine.getRoomState('room-3')?.status === 'DONE' &&
        engine.getRoomState('room-3')?.process.status === 'EXITED',
      5000,
      'room-3 DONE + EXITED',
    );
    expect(engine.getRoomState('room-3')?.process.exitCode).toBe(0);

    // Send real PTY input to idle room-1 and verify output in terminal ring buffer
    const room1RunId = engine.getRoomState('room-1')!.runId!;
    const pingRes = engine.sendInput({
      roomId: 'room-1',
      runId: room1RunId,
      data: 'ping\r',
    });
    expect(pingRes.ok).toBe(true);
    await waitFor(
      () =>
        engine.getTerminalSnapshot('room-1')?.snapshot.data.includes('[MOCK:PONG]') ??
        false,
      4000,
      'room-1 PONG output',
    );

    // Stop remaining active rooms and verify OS processes exit cleanly
    const pid1 = engine.getRoomState('room-1')!.process.pid!;
    const pid2 = engine.getRoomState('room-2')!.process.pid!;
    await engine.stopRoom({ roomId: 'room-1', runId: room1RunId });
    await engine.stopRoom({ roomId: 'room-2' });

    await waitFor(() => !isPidAlive(pid1) && !isPidAlive(pid2), 4000, 'PIDs exited');
    expect(engine.activeSessionCount()).toBe(0);
    },
    15000,
  );

  it(
    'handles ERROR exit, controlled STALLED + recovery, and child-group cleanup on stop/restart (A04, A06, A07)',
    async () => {
    const sb = createTempSandbox();
    const engine = new EngineCore({
      dbPath: sb.dbPath,
      allowedWorkspaceRoots: [sb.root],
      profiles: [
        {
          profileId: 'mock-error',
          adapter: 'mock',
          executable: process.execPath,
          args: [MOCK_AGENT, '--mode', 'error', '--step-ms', '20', '--task', 'err-job'],
          cwd: sb.ws1,
        },
        {
          profileId: 'mock-stall',
          adapter: 'mock',
          executable: process.execPath,
          args: [MOCK_AGENT, '--mode', 'stall', '--step-ms', '20', '--task', 'stall-job'],
          cwd: sb.ws2,
        },
        {
          profileId: 'shell-child',
          adapter: 'shell',
          executable: '/bin/sh',
          args: [],
          cwd: sb.ws3,
        },
        {
          profileId: 'escape-cwd',
          adapter: 'shell',
          executable: '/bin/sh',
          args: [],
          cwd: '/tmp',
        },
      ],
      rooms: [
        {
          roomId: 'room-err',
          agentId: 'a-err',
          name: 'Error Room',
          adapter: 'mock',
          position: { x: 0, y: 0 },
        },
        {
          roomId: 'room-stall',
          agentId: 'a-stall',
          name: 'Stall Room',
          adapter: 'mock',
          position: { x: 1, y: 0 },
        },
        {
          roomId: 'room-shell',
          agentId: 'a-shell',
          name: 'Shell Room',
          adapter: 'shell',
          position: { x: 2, y: 0 },
        },
      ],
      stallPolicy: { suspectAfterMs: 120, staleAfterMs: 400 },
      watcherDebounceMs: 50,
    });
    activeEngines.push(engine);

    // 1. Disallowed workspace cwd escape rejected
    const escapeRes = await engine.startRoom({
      roomId: 'room-shell',
      profileId: 'escape-cwd',
    });
    expect(escapeRes.ok).toBe(false);
    expect(escapeRes.code).toBe('UNAUTHORIZED');

    // 2. Non-zero exit -> ERROR with exitCode 2
    await engine.startRoom({ roomId: 'room-err', profileId: 'mock-error' });
    await waitFor(
      () => engine.getRoomState('room-err')?.status === 'ERROR',
      5000,
      'room-err ERROR',
    );
    expect(engine.getRoomState('room-err')?.process.exitCode).toBe(2);
    expect(engine.getRoomState('room-err')?.task.status).toBe('FAILED');

    // 3. Controlled stall suspicion + recovery without auto-kill
    const stallStart = await engine.startRoom({
      roomId: 'room-stall',
      profileId: 'mock-stall',
    });
    expect(stallStart.ok).toBe(true);
    const stallRunId = stallStart.room!.runId!;
    const stallPid = stallStart.room!.process.pid!;

    await waitFor(
      () =>
        engine.getTerminalSnapshot('room-stall')?.snapshot.data.includes('STALL_BEGIN') ??
        false,
      4000,
      'STALL_BEGIN output',
    );
    await new Promise((r) => setTimeout(r, 180));
    const stallTransitions = engine.runStallCheck();
    expect(stallTransitions.some((t) => t.toStatus === 'STALLED')).toBe(true);
    expect(engine.getRoomState('room-stall')?.status).toBe('STALLED');
    expect(engine.getRoomState('room-stall')?.activity.stallSuspected).toBe(true);
    // Process MUST NOT be killed on stall suspicion
    expect(isPidAlive(stallPid)).toBe(true);

    // Renewed evidence via stdin 'ping' recovers STALLED -> WORKING
    engine.sendInput({ roomId: 'room-stall', runId: stallRunId, data: 'ping\r' });
    await waitFor(
      () => engine.getRoomState('room-stall')?.status === 'WORKING',
      4000,
      'stall recovery to WORKING',
    );
    expect(engine.getRoomState('room-stall')?.activity.stallSuspected).toBe(false);

    // 4. Real shell spawns a child sleep process; stopping room cleans up owned process group (no orphan!)
    const shellStart = await engine.startRoom({
      roomId: 'room-shell',
      profileId: 'shell-child',
    });
    expect(shellStart.ok).toBe(true);
    const shellRunId = shellStart.room!.runId!;
    const shellPid = shellStart.room!.process.pid!;

    const childPidFile = path.join(sb.ws3, 'child.pid');
    engine.resizeTerminal({ roomId: 'room-shell', runId: shellRunId, cols: 110, rows: 35 });
    engine.sendInput({
      roomId: 'room-shell',
      runId: shellRunId,
      data: `sleep 60 & echo $! > "${childPidFile}"\r`,
    });

    await waitFor(
      () => fs.existsSync(childPidFile) && fs.readFileSync(childPidFile, 'utf8').trim().length > 0,
      4000,
      'child.pid written',
    );
    const grandchildPid = Number.parseInt(
      fs.readFileSync(childPidFile, 'utf8').trim(),
      10,
    );
    expect(grandchildPid).toBeGreaterThan(0);
    expect(isPidAlive(grandchildPid)).toBe(true);

    // Stop room-shell -> both shell and grandchild in owned process group are terminated
    await engine.stopRoom({ roomId: 'room-shell', runId: shellRunId });
    await waitFor(
      () => !isPidAlive(shellPid) && !isPidAlive(grandchildPid),
      4000,
      'shell and grandchild cleaned up',
    );
    expect(engine.getRoomState('room-shell')?.status).toBe('CLOSED');

    // Restart room-stall -> produces fresh runId and cleans up old PID
    const restartRes = await engine.restartRoom({ roomId: 'room-stall' });
    expect(restartRes.ok).toBe(true);
    expect(restartRes.room?.runId).not.toBe(stallRunId);
    await waitFor(() => !isPidAlive(stallPid), 4000, 'old stall PID cleaned up');
    },
    15000,
  );

  it(
    'tracks debounced workspace file changes (ignoring .git/node_modules) and persists across SQLite restart (A07, A08)',
    async () => {
    const sb = createTempSandbox();
    fs.mkdirSync(path.join(sb.ws1, '.git'), { recursive: true });
    fs.mkdirSync(path.join(sb.ws1, 'node_modules', 'pkg'), { recursive: true });

    const profile: AgentProfileConfig = {
      profileId: 'mock-idle-fs',
      adapter: 'mock',
      executable: process.execPath,
      args: [MOCK_AGENT, '--mode', 'idle', '--task', 'fs-watch'],
      cwd: sb.ws1,
    };

    const engine1 = new EngineCore({
      dbPath: sb.dbPath,
      allowedWorkspaceRoots: [sb.root],
      profiles: [profile],
      rooms: [
        {
          roomId: 'room-fs',
          agentId: 'a-fs',
          name: 'Watcher Room',
          adapter: 'mock',
          position: { x: 0, y: 0 },
        },
      ],
      watcherDebounceMs: 60,
    });
    activeEngines.push(engine1);

    const startRes = await engine1.startRoom({
      roomId: 'room-fs',
      profileId: 'mock-idle-fs',
    });
    expect(startRes.ok).toBe(true);
    const oldRunId = startRes.room!.runId!;

    await waitFor(
      () => engine1.getRoomState('room-fs')?.status === 'IDLE',
      4000,
      'room-fs IDLE',
    );

    // Ignored dirs should NOT increment filesChanged
    fs.writeFileSync(path.join(sb.ws1, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(sb.ws1, 'node_modules', 'pkg', 'index.js'), 'export {};\n');
    await new Promise((r) => setTimeout(r, 150));
    expect(engine1.getRoomState('room-fs')?.activity.filesChanged).toBe(0);

    // Real workspace source files SHOULD increment filesChanged (debounced)
    fs.writeFileSync(path.join(sb.ws1, 'a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(sb.ws1, 'b.ts'), 'export const b = 2;\n');
    await waitFor(
      () => (engine1.getRoomState('room-fs')?.activity.filesChanged ?? 0) >= 2,
      4000,
      'debounced workspace file changes',
    );
    expect(engine1.getRoomState('room-fs')?.activity.lastFileChangeAt).not.toBeNull();

    // Simulate ungraceful crash persistence: close DB directly after stopping child cleanly
    // First snapshot state with RUNNING run in DB, then stop process without updating DB to test boot recovery
    const persistedBeforeCrash: RoomState = engine1.getRoomState('room-fs')!;
    expect(persistedBeforeCrash.process.status).toBe('RUNNING');
    await engine1.shutdown(1000);
    activeEngines.pop();

    // Re-inject a stale RUNNING row in SQLite to simulate a hard crash before clean shutdown
    const { EngineDatabase } = await import('@spatial-office/engine');
    const crashDb = new EngineDatabase(sb.dbPath);
    crashDb.upsertRoom(persistedBeforeCrash);
    crashDb.updateRun({
      runId: oldRunId,
      pid: persistedBeforeCrash.process.pid,
      status: 'RUNNING',
      endedAt: null,
      reason: null,
    });
    crashDb.close();

    // Boot fresh EngineCore against same SQLite DB -> must mark stale run CLOSED/INTERRUPTED, never auto-reattach
    const engine2 = new EngineCore({
      dbPath: sb.dbPath,
      allowedWorkspaceRoots: [sb.root],
      profiles: [profile],
    });
    activeEngines.push(engine2);

    expect(engine2.bootRecovery.interruptedRuns).toBe(1);
    expect(engine2.bootRecovery.interruptedRooms).toContain('room-fs');
    expect(engine2.activeSessionCount()).toBe(0);

    const recovered = engine2.getRoomState('room-fs')!;
    expect(recovered.status).toBe('CLOSED');
    expect(recovered.statusReason).toBe('engine-restart-interrupted');
    expect(recovered.process.pid).toBeNull();
    expect(recovered.process.status).toBe('STOPPED');

    // Explicit restart after recovery launches a brand new runId cleanly
    const freshStart = await engine2.startRoom({
      roomId: 'room-fs',
      profileId: 'mock-idle-fs',
      expectedVersion: recovered.version,
    });
    expect(freshStart.ok).toBe(true);
    expect(freshStart.room?.runId).not.toBe(oldRunId);
    },
    15000,
  );
});
