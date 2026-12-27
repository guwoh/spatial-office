import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { EngineDatabase } from '../src/database/engine-db.js';
import { EngineCore } from '../src/engine.js';
import {
  DagScheduler,
  defaultAllowedGateExecutables,
  validateMissionSpec,
  type MissionSpec,
} from '../src/orchestration/dag-scheduler.js';
import {
  GIB,
  ResourceGuard,
  type ResourceTelemetrySnapshot,
} from '../src/orchestration/resource-guard.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '../../..');
const MOCK_SCRIPT = path.join(PROJECT_ROOT, 'fixtures/agents/mock-agent.mjs');

function healthyTelemetry(
  overrides: Partial<ResourceTelemetrySnapshot> = {},
): ResourceTelemetrySnapshot {
  return {
    sampledAt: new Date().toISOString(),
    ramAvailableBytes: 8 * GIB,
    diskFreeBytes: 80 * GIB,
    cpuCount: 8,
    loadAvg1m: 0.5,
    loadPerCpu: 0.06,
    cpuTempC: 50,
    thermalSensor: 'k10temp',
    acOnline: true,
    sensorUnavailable: false,
    ...overrides,
  };
}

describe('DagScheduler (zero-token deterministic orchestration)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  function makeEnv(telemetryFn?: () => ResourceTelemetrySnapshot) {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-p5-dag-'));
    const ws1 = path.join(tmpRoot, 'ws1');
    const ws2 = path.join(tmpRoot, 'ws2');
    const ws3 = path.join(tmpRoot, 'ws3');
    for (const d of [ws1, ws2, ws3]) fs.mkdirSync(d, { recursive: true });
    const dbPath = path.join(tmpRoot, 'engine.sqlite');

    const engine = new EngineCore({
      dbPath,
      allowedWorkspaceRoots: [tmpRoot],
      maxConcurrentSessions: 3,
      profiles: [
        {
          profileId: 'ok-fast',
          adapter: 'mock',
          cwd: ws1,
          executable: process.execPath,
          args: [MOCK_SCRIPT, '--mode', 'done', '--step-ms', '40', '--task', 'ok-fast'],
        },
        {
          profileId: 'ok-ws2',
          adapter: 'mock',
          cwd: ws2,
          executable: process.execPath,
          args: [MOCK_SCRIPT, '--mode', 'done', '--step-ms', '40', '--task', 'ok-ws2'],
        },
        {
          profileId: 'ok-ws3',
          adapter: 'mock',
          cwd: ws3,
          executable: process.execPath,
          args: [MOCK_SCRIPT, '--mode', 'done', '--step-ms', '40', '--task', 'ok-ws3'],
        },
        {
          profileId: 'ok-slow-ws1',
          adapter: 'mock',
          cwd: ws1,
          executable: process.execPath,
          args: [MOCK_SCRIPT, '--mode', 'work', '--step-ms', '80', '--steps', '3', '--task', 'slow-ws1'],
        },
        {
          profileId: 'fail-always',
          adapter: 'mock',
          cwd: ws1,
          executable: process.execPath,
          args: [MOCK_SCRIPT, '--mode', 'error', '--step-ms', '30', '--task', 'fail-always'],
        },
        {
          profileId: 'stall-forever',
          adapter: 'mock',
          cwd: ws1,
          executable: process.execPath,
          args: [MOCK_SCRIPT, '--mode', 'stall', '--step-ms', '30', '--task', 'stall-forever'],
        },
      ],
    });

    const resourceGuard = new ResourceGuard({
      targetDir: tmpRoot,
      sampler: telemetryFn ?? (() => healthyTelemetry()),
    });

    const scheduler = new DagScheduler({
      engine,
      resourceGuard,
      allowedWorkspaceRoots: [tmpRoot],
      pollIntervalMs: 50,
    });

    cleanups.push(async () => {
      await scheduler.shutdown();
      await engine.shutdown();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    return { tmpRoot, ws1, ws2, ws3, dbPath, engine, resourceGuard, scheduler };
  }

  it('validates DAGs: rejects cycles, missing deps, duplicate IDs, workspace escapes, and non-allowlisted gates', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-p5-val-'));
    const ws1 = path.join(tmpRoot, 'ws1');
    fs.mkdirSync(ws1, { recursive: true });
    cleanups.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    const allowlist = new Set(defaultAllowedGateExecutables());

    // Cycle detection
    const cyclic: MissionSpec = {
      missionProfile: 'cyclic',
      name: 'Cyclic DAG',
      tasks: [
        { id: 'a', name: 'A', profileId: 'p', workspace: ws1, dependsOn: ['b'] },
        { id: 'b', name: 'B', profileId: 'p', workspace: ws1, dependsOn: ['a'] },
      ],
    };
    const rCycle = validateMissionSpec(cyclic, {
      allowedWorkspaceRoots: [tmpRoot],
      allowedGateExecutables: allowlist,
    });
    expect(rCycle.ok).toBe(false);
    expect(rCycle.errors.some((e) => e.includes('cycle'))).toBe(true);

    // Missing dependency + duplicate ID + workspace escape + disallowed gate (/bin/sh)
    const bad: MissionSpec = {
      missionProfile: 'bad',
      name: 'Bad DAG',
      maxConcurrency: 5,
      tasks: [
        {
          id: 't1',
          name: 'T1',
          profileId: 'p',
          workspace: '/etc',
          dependsOn: ['ghost'],
          acceptanceGate: { executable: '/bin/sh', args: ['-c', 'echo nope'] },
        },
        {
          id: 't1',
          name: 'Dup',
          profileId: 'p',
          workspace: ws1,
          dependsOn: [],
        },
      ],
    };
    const rBad = validateMissionSpec(bad, {
      allowedWorkspaceRoots: [tmpRoot],
      allowedGateExecutables: allowlist,
    });
    expect(rBad.ok).toBe(false);
    expect(rBad.errors.some((e) => e.includes('maxConcurrency'))).toBe(true);
    expect(rBad.errors.some((e) => e.includes('Duplicate task id'))).toBe(true);
    expect(rBad.errors.some((e) => e.includes('outside allowed roots'))).toBe(true);
    expect(rBad.errors.some((e) => e.includes('not allowlisted'))).toBe(true);
    expect(rBad.errors.some((e) => e.includes('missing dependency'))).toBe(true);
  });

  it('runs job1 -> job2 + independent job3 with real PTYs and proves acceptance gate executed', async () => {
    const { ws1, ws2, ws3, scheduler } = makeEnv();
    const marker1 = path.join(ws1, 'gate-1-proof.txt');
    const marker2 = path.join(ws2, 'gate-2-proof.txt');

    const spec: MissionSpec = {
      missionProfile: 'test-dag',
      name: 'Test DAG',
      maxConcurrency: 3,
      tasks: [
        {
          id: 'job1',
          name: 'Job 1',
          profileId: 'ok-fast',
          workspace: ws1,
          dependsOn: [],
          priority: 10,
          acceptanceGate: {
            executable: process.execPath,
            args: ['-e', "require('node:fs').writeFileSync('gate-1-proof.txt', 'ok');"],
          },
        },
        {
          id: 'job2',
          name: 'Job 2',
          profileId: 'ok-ws2',
          workspace: ws2,
          dependsOn: ['job1'],
          priority: 5,
          acceptanceGate: {
            executable: process.execPath,
            args: [
              '-e',
              `const fs=require('node:fs'); if(!fs.existsSync(${JSON.stringify(marker1)})) process.exit(9); fs.writeFileSync('gate-2-proof.txt', 'verified');`,
            ],
          },
        },
        {
          id: 'job3',
          name: 'Job 3',
          profileId: 'ok-ws3',
          workspace: ws3,
          dependsOn: [],
          priority: 8,
        },
      ],
    };

    const start = await scheduler.startMissionSpec(spec);
    expect(start.ok).toBe(true);
    const done = await scheduler.waitForMission(start.mission!.missionId, 15000);

    expect(done.state).toBe('COMPLETED');
    expect(done.tasks.every((t) => t.status === 'COMPLETED')).toBe(true);
    expect(done.tasks.find((t) => t.id === 'job1')?.gatePassed).toBe(true);
    expect(done.tasks.find((t) => t.id === 'job2')?.gatePassed).toBe(true);
    expect(fs.existsSync(marker1)).toBe(true);
    expect(fs.existsSync(marker2)).toBe(true);

    // job1 must have been dispatched before job2
    expect(done.executionOrder.indexOf('job1')).toBeLessThan(
      done.executionOrder.indexOf('job2'),
    );
  });

  it('retries failed task up to maxRetries, blocks downstream child, and lets independent branch complete', async () => {
    const { ws1, ws2, ws3, scheduler } = makeEnv();

    const spec: MissionSpec = {
      missionProfile: 'fail-cascade',
      name: 'Fail Cascade',
      tasks: [
        {
          id: 'fail-parent',
          name: 'Failing Parent',
          profileId: 'fail-always',
          workspace: ws1,
          dependsOn: [],
          maxRetries: 1,
          retryBackoffMs: 50,
        },
        {
          id: 'blocked-child',
          name: 'Blocked Child',
          profileId: 'ok-ws2',
          workspace: ws2,
          dependsOn: ['fail-parent'],
        },
        {
          id: 'indep-branch',
          name: 'Independent Branch',
          profileId: 'ok-ws3',
          workspace: ws3,
          dependsOn: [],
        },
      ],
    };

    const start = await scheduler.startMissionSpec(spec);
    expect(start.ok).toBe(true);
    const done = await scheduler.waitForMission(start.mission!.missionId, 15000);

    expect(done.state).toBe('FAILED');
    const parent = done.tasks.find((t) => t.id === 'fail-parent')!;
    const child = done.tasks.find((t) => t.id === 'blocked-child')!;
    const indep = done.tasks.find((t) => t.id === 'indep-branch')!;

    expect(parent.status).toBe('FAILED');
    expect(parent.attempts).toBe(2); // 1 initial + 1 retry
    expect(child.status).toBe('CANCELLED');
    expect(child.attempts).toBe(0);
    expect(indep.status).toBe('COMPLETED');
  });

  it('fails task when acceptance gate exits non-zero and blocks downstream', async () => {
    const { ws1, ws2, scheduler } = makeEnv();

    const spec: MissionSpec = {
      missionProfile: 'gate-fail',
      name: 'Gate Failure',
      tasks: [
        {
          id: 'j1',
          name: 'Gate Fails',
          profileId: 'ok-fast',
          workspace: ws1,
          dependsOn: [],
          maxRetries: 0,
          acceptanceGate: {
            executable: process.execPath,
            args: ['-e', 'process.exit(42)'],
          },
        },
        {
          id: 'j2',
          name: 'Blocked by Gate',
          profileId: 'ok-ws2',
          workspace: ws2,
          dependsOn: ['j1'],
        },
      ],
    };

    const start = await scheduler.startMissionSpec(spec);
    const done = await scheduler.waitForMission(start.mission!.missionId, 15000);

    expect(done.state).toBe('FAILED');
    expect(done.tasks.find((t) => t.id === 'j1')?.gatePassed).toBe(false);
    expect(done.tasks.find((t) => t.id === 'j1')?.status).toBe('FAILED');
    expect(done.tasks.find((t) => t.id === 'j2')?.status).toBe('CANCELLED');
  });

  it('enforces canonical workspace lock (one writer per workspace) and resource guard fail-closed throttling', async () => {
    let pressure = true;
    const { ws1, scheduler } = makeEnv(() =>
      healthyTelemetry({
        ramAvailableBytes: pressure ? 0.5 * GIB : 8 * GIB,
      }),
    );

    let maxConcurrentInWs1 = 0;
    scheduler.addListener({
      onMissionPatch: (snap) => {
        const running = snap.tasks.filter((t) => t.status === 'RUNNING').length;
        if (running > maxConcurrentInWs1) maxConcurrentInWs1 = running;
      },
    });

    const spec: MissionSpec = {
      missionProfile: 'ws-lock-and-pressure',
      name: 'Workspace Lock & Pressure',
      maxConcurrency: 3,
      tasks: [
        { id: 'w1', name: 'Writer 1', profileId: 'ok-slow-ws1', workspace: ws1, dependsOn: [], priority: 10 },
        { id: 'w2', name: 'Writer 2', profileId: 'ok-slow-ws1', workspace: ws1, dependsOn: [], priority: 5 },
      ],
    };

    const start = await scheduler.startMissionSpec(spec);
    expect(start.ok).toBe(true);

    // Under simulated memory pressure, neither task should dispatch
    await new Promise((r) => setTimeout(r, 120));
    const duringPressure = scheduler.getMission(start.mission!.missionId)!;
    expect(duringPressure.tasks.every((t) => t.status === 'QUEUED')).toBe(true);
    expect(duringPressure.lastResourceDecision?.blocked).toBe(true);

    // Release memory pressure -> tasks run sequentially due to canonical workspace lock
    pressure = false;
    const done = await scheduler.waitForMission(start.mission!.missionId, 15000);
    expect(done.state).toBe('COMPLETED');
    expect(maxConcurrentInWs1).toBe(1);
    expect(done.executionOrder).toEqual(['w1', 'w2']);
  });

  it('detects task timeout and supports explicit mission cancellation', async () => {
    const { ws1, scheduler } = makeEnv();

    // 1. Timeout
    const timeoutStart = await scheduler.startMissionSpec({
      missionProfile: 'timeout-test',
      name: 'Timeout Test',
      tasks: [
        {
          id: 'hang',
          name: 'Hanging Task',
          profileId: 'stall-forever',
          workspace: ws1,
          dependsOn: [],
          maxRetries: 0,
          timeoutMs: 350,
        },
      ],
    });
    const timedOut = await scheduler.waitForMission(timeoutStart.mission!.missionId, 10000);
    expect(timedOut.state).toBe('FAILED');
    expect(timedOut.taskDetails[0]?.error).toContain('task-timeout');

    // 2. Explicit cancellation
    const cancelStart = await scheduler.startMissionSpec({
      missionProfile: 'cancel-test',
      name: 'Cancel Test',
      tasks: [
        {
          id: 'hang2',
          name: 'Cancellable Task',
          profileId: 'stall-forever',
          workspace: ws1,
          dependsOn: [],
          maxRetries: 0,
          timeoutMs: 10000,
        },
      ],
    });
    await new Promise((r) => setTimeout(r, 120));
    const cancelled = await scheduler.cancelMission(cancelStart.mission!.missionId);
    expect(cancelled.ok).toBe(true);
    expect(cancelled.mission?.state).toBe('CANCELLED');
    expect(cancelled.mission?.tasks[0]?.status).toBe('CANCELLED');
  });

  it('persists missions in SQLite and marks interrupted missions on engine restart without auto-rerun', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-p5-db-'));
    const dbPath = path.join(tmpRoot, 'engine.sqlite');
    cleanups.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

    const db1 = new EngineDatabase(dbPath);
    const now = new Date().toISOString();
    db1.upsertMission({
      missionId: 'mission-crash-1',
      profile: 'demo-dag',
      state: 'RUNNING',
      version: 2,
      createdAt: now,
      updatedAt: now,
      tasks: [
        {
          id: 'job1',
          name: 'Job 1',
          status: 'COMPLETED',
          roomId: 'dag-1',
          dependsOn: [],
          attempts: 1,
          exitCode: 0,
          gatePassed: true,
        },
        {
          id: 'job2',
          name: 'Job 2',
          status: 'RUNNING',
          roomId: 'dag-2',
          dependsOn: ['job1'],
          attempts: 1,
          exitCode: null,
          gatePassed: null,
        },
      ],
    });
    db1.close();

    // Reopen DB on simulated restart
    const db2 = new EngineDatabase(dbPath);
    const recovery = db2.recoverStaleRunsOnBoot();
    expect(recovery.interruptedMissions).toContain('mission-crash-1');

    const recovered = db2.getMission('mission-crash-1')!;
    expect(recovered.state).toBe('INTERRUPTED');
    expect(recovered.tasks.find((t) => t.id === 'job1')?.status).toBe('COMPLETED');
    expect(recovered.tasks.find((t) => t.id === 'job2')?.status).toBe('INTERRUPTED');
    db2.close();
  });
});
