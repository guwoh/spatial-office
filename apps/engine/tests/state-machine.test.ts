import { describe, expect, it } from 'vitest';
import {
  RoomStateMachine,
  type Clock,
} from '../src/state/room-state-machine.js';

function createFakeClock(startMs = Date.parse('2026-12-24T02:00:00.000Z')) {
  let now = startMs;
  const clock: Clock = {
    nowMs: () => now,
    nowIso: () => new Date(now).toISOString(),
  };
  return {
    clock,
    advance(ms: number) {
      now += ms;
    },
  };
}

describe('RoomStateMachine (A04, A06, A07)', () => {
  it('transitions cleanly through CLOSED -> STARTING -> IDLE -> WORKING -> WAITING_INPUT -> WORKING -> DONE -> ERROR', () => {
    const fake = createFakeClock();
    const sm = new RoomStateMachine(
      {
        roomId: 'room-001',
        agentId: 'mock-01',
        name: 'Builder',
        adapter: 'mock',
        position: { x: 1, y: 1 },
      },
      fake.clock,
    );

    expect(sm.getState().status).toBe('CLOSED');
    expect(sm.getState().process.status).toBe('STOPPED');
    expect(sm.getState().task.status).toBe('NONE');

    sm.beginStart('run-1');
    expect(sm.getState().status).toBe('STARTING');
    expect(sm.getState().process.status).toBe('STARTING');

    sm.markSpawned('run-1', 12345);
    expect(sm.getState().process.status).toBe('RUNNING');
    expect(sm.getState().process.pid).toBe(12345);

    sm.applyAdapterEvent('run-1', {
      type: 'ready',
      reason: 'adapter-ready',
      source: 'mock',
    });
    expect(sm.getState().status).toBe('IDLE');

    sm.applyAdapterEvent('run-1', {
      type: 'task_started',
      taskId: 't-1',
      taskName: 'build',
      reason: 'task-started',
      source: 'mock',
    });
    expect(sm.getState().status).toBe('WORKING');
    expect(sm.getState().task.status).toBe('RUNNING');

    // Prompt detected -> WAITING_INPUT
    sm.applyAdapterEvent('run-1', {
      type: 'prompt_detected',
      prompt: {
        id: 'p-1',
        kind: 'CONFIRMATION',
        message: 'Continue?',
        options: ['yes', 'no'],
      },
      reason: 'known-confirmation',
      source: 'mock',
    });
    const waitingState = sm.getState();
    expect(waitingState.status).toBe('WAITING_INPUT');
    expect(waitingState.task.status).toBe('WAITING_INPUT');
    expect(waitingState.pendingInput?.id).toBe('p-1');

    // Wrong option / stale version rejected
    expect(
      sm.validateAndMarkPromptResponse({
        runId: 'run-1',
        promptId: 'p-1',
        option: 'maybe',
        expectedVersion: waitingState.version,
      }),
    ).toMatchObject({ ok: false, code: 'INVALID_OPTION' });

    expect(
      sm.validateAndMarkPromptResponse({
        runId: 'run-1',
        promptId: 'p-1',
        option: 'yes',
        expectedVersion: waitingState.version - 1,
      }),
    ).toMatchObject({ ok: false, code: 'STALE_VERSION' });

    // Valid prompt response consumed once, stays WAITING_INPUT until actual resume output
    expect(
      sm.validateAndMarkPromptResponse({
        runId: 'run-1',
        promptId: 'p-1',
        option: 'yes',
        expectedVersion: waitingState.version,
      }),
    ).toMatchObject({ ok: true });
    expect(sm.getState().status).toBe('WAITING_INPUT');

    // Second attempt on same promptId rejected (consumed once)
    expect(
      sm.validateAndMarkPromptResponse({
        runId: 'run-1',
        promptId: 'p-1',
        option: 'yes',
        expectedVersion: waitingState.version,
      }),
    ).toMatchObject({ ok: false, code: 'STALE_PROMPT' });

    // Resumed output transitions back to WORKING and clears pendingInput
    sm.applyAdapterEvent('run-1', {
      type: 'prompt_resolved',
      promptId: 'p-1',
      option: 'yes',
      accepted: true,
      reason: 'prompt-accepted',
      source: 'mock',
    });
    expect(sm.getState().status).toBe('WORKING');
    expect(sm.getState().pendingInput).toBeNull();

    // Explicit completion while process stays alive -> DONE
    sm.applyAdapterEvent('run-1', {
      type: 'task_completed',
      reason: 'completed',
      source: 'mock',
    });
    expect(sm.getState().status).toBe('DONE');
    expect(sm.getState().process.status).toBe('RUNNING');
    expect(sm.getState().task.status).toBe('COMPLETED');

    // Idle prompt after success MUST NOT erase DONE
    sm.applyAdapterEvent('run-1', {
      type: 'idle',
      reason: 'awaiting next command',
      source: 'mock',
    });
    expect(sm.getState().status).toBe('DONE');

    // Next task resets DONE -> WORKING
    sm.applyAdapterEvent('run-1', {
      type: 'task_started',
      taskId: 't-2',
      taskName: 'test',
      reason: 'task-started',
      source: 'mock',
    });
    expect(sm.getState().status).toBe('WORKING');

    // Unexpected failure -> ERROR
    sm.applyProcessExit('run-1', 2, {
      roomStatus: 'ERROR',
      taskStatus: 'FAILED',
      reason: 'process-exited-2',
    });
    expect(sm.getState().status).toBe('ERROR');
    expect(sm.getState().process.status).toBe('FAILED');
    expect(sm.getState().process.exitCode).toBe(2);
    expect(sm.getState().task.status).toBe('FAILED');
  });

  it('ignores callbacks from stale runIds', () => {
    const fake = createFakeClock();
    const sm = new RoomStateMachine(
      {
        roomId: 'room-002',
        agentId: 'mock-02',
        name: 'Tester',
        adapter: 'mock',
        position: { x: 2, y: 1 },
      },
      fake.clock,
    );

    sm.beginStart('run-1');
    sm.markSpawned('run-1', 1001);
    sm.beginStart('run-2');
    sm.markSpawned('run-2', 1002);

    const versionBefore = sm.getState().version;
    expect(
      sm.applyAdapterEvent('run-1', {
        type: 'task_failed',
        reason: 'late-error',
        source: 'mock',
      }),
    ).toBeNull();
    expect(
      sm.applyProcessExit('run-1', 1, {
        roomStatus: 'ERROR',
        taskStatus: 'FAILED',
        reason: 'late-exit',
      }),
    ).toBeNull();
    expect(sm.getState().version).toBe(versionBefore);
    expect(sm.getState().runId).toBe('run-2');
    expect(sm.getState().process.pid).toBe(1002);
  });

  it('handles controlled stall suspicion, quiet inference grace, and recovery with fake clock', () => {
    const fake = createFakeClock();
    const sm = new RoomStateMachine(
      {
        roomId: 'room-003',
        agentId: 'mock-03',
        name: 'Researcher',
        adapter: 'mock',
        position: { x: 3, y: 1 },
      },
      fake.clock,
    );

    sm.beginStart('run-1');
    sm.markSpawned('run-1', 2001);
    sm.applyAdapterEvent('run-1', {
      type: 'task_started',
      taskId: 't-1',
      taskName: 'long-think',
      reason: 'task-started',
      source: 'mock',
    });

    const policy = { suspectAfterMs: 60_000, staleAfterMs: 180_000 };

    // Quiet inference: at 90s (> suspectAfterMs, < staleAfterMs), must NOT mark STALLED or fail
    fake.advance(90_000);
    expect(
      sm.evaluateStall({ policy, quietInferenceExpected: true }),
    ).toBeNull();
    expect(sm.getState().status).toBe('WORKING');

    // Standard adapter: at 90s (>= suspectAfterMs), marks STALLED (reversible, process still RUNNING)
    const stallTr = sm.evaluateStall({ policy, quietInferenceExpected: false });
    expect(stallTr).not.toBeNull();
    expect(sm.getState().status).toBe('STALLED');
    expect(sm.getState().activity.stallSuspected).toBe(true);
    expect(sm.getState().process.status).toBe('RUNNING');

    // Renewed evidence (file change) recovers STALLED -> WORKING
    fake.advance(5_000);
    const recoverTr = sm.recordFileChange(2);
    expect(recoverTr).not.toBeNull();
    expect(sm.getState().status).toBe('WORKING');
    expect(sm.getState().activity.stallSuspected).toBe(false);
    expect(sm.getState().activity.filesChanged).toBe(2);
  });
});
