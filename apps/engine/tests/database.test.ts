import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CURRENT_SCHEMA_VERSION,
  EngineDatabase,
} from '../src/database/engine-db.js';
import { RoomStateMachine } from '../src/state/room-state-machine.js';

const tempDirs: string[] = [];

function createTempDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spatial-as-db-'));
  tempDirs.push(dir);
  return path.join(dir, 'engine.sqlite');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('EngineDatabase SQLite persistence & boot recovery (A08)', () => {
  it('migrates schema, persists rooms/runs/transitions/receipts, and marks stale runs interrupted on reopen', () => {
    const dbPath = createTempDbPath();
    const db1 = new EngineDatabase(dbPath);
    expect(db1.getSchemaVersion()).toBe(CURRENT_SCHEMA_VERSION);

    const activeRoom = new RoomStateMachine({
      roomId: 'room-active',
      agentId: 'mock-01',
      name: 'Active Worker',
      adapter: 'mock',
      position: { x: 0, y: 0 },
    });
    const t1 = activeRoom.beginStart('run-active-1');
    db1.upsertRoom(activeRoom.getState());
    db1.recordTransition(t1);
    db1.insertRun({
      runId: 'run-active-1',
      roomId: 'room-active',
      adapter: 'mock',
      profileId: 'mock-work',
      pid: 99999,
      status: 'RUNNING',
      startedAt: t1.timestamp,
    });
    const t2 = activeRoom.markSpawned('run-active-1', 99999)!;
    db1.upsertRoom(activeRoom.getState());
    db1.recordTransition(t2);
    const t3 = activeRoom.applyAdapterEvent('run-active-1', {
      type: 'task_started',
      taskId: 'task-1',
      taskName: 'compile',
      reason: 'task-started',
      source: 'mock',
    })!;
    db1.upsertRoom(activeRoom.getState());
    db1.recordTransition(t3);

    const doneRoom = new RoomStateMachine({
      roomId: 'room-done',
      agentId: 'mock-02',
      name: 'Completed Worker',
      adapter: 'mock',
      position: { x: 1, y: 0 },
    });
    doneRoom.beginStart('run-done-1');
    doneRoom.markSpawned('run-done-1', 88888);
    doneRoom.applyProcessExit('run-done-1', 0, {
      roomStatus: 'DONE',
      taskStatus: 'COMPLETED',
      reason: 'process-exited-0',
    });
    db1.upsertRoom(doneRoom.getState());

    db1.saveCommandReceipt({
      requestId: 'req-1',
      clientId: 'client-a',
      commandType: 'room.start',
      roomId: 'room-active',
      ok: true,
      code: 'OK',
      message: 'started',
      createdAt: new Date().toISOString(),
    });
    expect(db1.getCommandReceipt('client-a', 'req-1')?.code).toBe('OK');

    db1.close();

    // Reopen fresh EngineDatabase instance simulating Engine restart
    const db2 = new EngineDatabase(dbPath);
    const recovery = db2.recoverStaleRunsOnBoot();
    expect(recovery.interruptedRuns).toBe(1);
    expect(recovery.interruptedRooms).toEqual(['room-active']);

    const reloadedRooms = db2.loadAllRooms();
    const recoveredActive = reloadedRooms.find((r) => r.roomId === 'room-active')!;
    const recoveredDone = reloadedRooms.find((r) => r.roomId === 'room-done')!;

    expect(recoveredActive.status).toBe('CLOSED');
    expect(recoveredActive.statusReason).toBe('engine-restart-interrupted');
    expect(recoveredActive.process.pid).toBeNull();
    expect(recoveredActive.process.status).toBe('STOPPED');
    expect(recoveredActive.task.status).toBe('INTERRUPTED');

    // Already-DONE room remains untouched
    expect(recoveredDone.status).toBe('DONE');
    expect(recoveredDone.task.status).toBe('COMPLETED');

    const persistedRun = db2.getRun('run-active-1')!;
    expect(persistedRun.status).toBe('INTERRUPTED');
    expect(persistedRun.pid).toBeNull();
    expect(persistedRun.endedAt).not.toBeNull();

    const transitions = db2.getTransitions('room-active');
    expect(transitions.length).toBeGreaterThanOrEqual(4);
    expect(transitions[transitions.length - 1]?.reason).toBe(
      'engine-restart-interrupted',
    );

    db2.close();
  });
});
