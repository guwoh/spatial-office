import { describe, expect, it } from 'vitest';
import {
  PROTOCOL_VERSION,
  applyRoomPatch,
  validateClientCommand,
  validateRoomState,
  validateServerMessage,
  type RoomState,
} from '../src/index.js';

function makeRoom(overrides: Partial<RoomState> = {}): RoomState {
  return {
    roomId: 'room-001',
    agentId: 'gemini-01',
    runId: 'run-0007',
    name: 'PCB Engineer',
    adapter: 'gemini',
    version: 42,
    status: 'WAITING_INPUT',
    statusReason: 'known-confirmation',
    process: {
      pid: 18420,
      status: 'RUNNING',
      startedAt: '2026-12-24T01:00:00Z',
      exitCode: null,
    },
    task: {
      id: 'task-006',
      name: 'Optimize PCB layout',
      status: 'WAITING_INPUT',
      startedAt: '2026-12-24T01:00:10Z',
      progress: null,
    },
    activity: {
      lastOutputAt: '2026-12-24T01:12:00Z',
      lastFileChangeAt: null,
      lastHeartbeatAt: null,
      filesChanged: 12,
      stallSuspected: false,
    },
    pendingInput: {
      id: 'prompt-017',
      kind: 'CONFIRMATION',
      message: 'Apply changes?',
      options: ['yes', 'no'],
      detectedAt: '2026-12-24T01:12:00Z',
    },
    position: { x: 2, y: 1 },
    ...overrides,
  };
}

describe('@spatial-office/protocol v1', () => {
  it('validates canonical room snapshot and roundtrips JSON', () => {
    const room = makeRoom();
    const parsed = JSON.parse(JSON.stringify(room));
    const res = validateRoomState(parsed);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.roomId).toBe('room-001');
      expect(res.value.pendingInput?.kind).toBe('CONFIRMATION');
    }
  });

  it('rejects unknown fields on room state', () => {
    const invalid = { ...makeRoom(), unexpectedField: true };
    const res = validateRoomState(invalid);
    expect(res.ok).toBe(false);
  });

  it('validates server messages (snapshot, patch, terminal, command result, mission)', () => {
    const messages = [
      {
        protocolVersion: PROTOCOL_VERSION,
        eventId: 'evt-1',
        sequence: 1,
        engineInstanceId: 'eng-1',
        timestamp: '2026-12-24T01:12:00Z',
        type: 'engine.snapshot',
        payload: { rooms: [makeRoom()], baselineSequence: 1 },
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        eventId: 'evt-2',
        sequence: 2,
        engineInstanceId: 'eng-1',
        timestamp: '2026-12-24T01:12:01Z',
        type: 'room.patch',
        roomId: 'room-001',
        runId: 'run-0007',
        payload: {
          baseVersion: 42,
          version: 43,
          changes: {
            status: 'WORKING',
            pendingInput: null,
          },
        },
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        eventId: 'evt-3',
        engineInstanceId: 'eng-1',
        timestamp: '2026-12-24T01:12:02Z',
        type: 'terminal.output',
        roomId: 'room-001',
        runId: 'run-0007',
        payload: {
          roomId: 'room-001',
          runId: 'run-0007',
          outputSeq: 15,
          data: '\x1b[32mhello\x1b[0m\r\n',
        },
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        eventId: 'evt-4',
        sequence: 3,
        engineInstanceId: 'eng-1',
        timestamp: '2026-12-24T01:12:03Z',
        type: 'command.result',
        roomId: 'room-001',
        payload: {
          requestId: 'req-1',
          ok: false,
          code: 'STALE_PROMPT',
          message: 'Prompt already consumed',
        },
      },
    ];

    for (const msg of messages) {
      const res = validateServerMessage(JSON.parse(JSON.stringify(msg)));
      expect(res.ok).toBe(true);
    }
  });

  it('validates client commands and rejects invalid inputs', () => {
    const validCommands = [
      {
        protocolVersion: 1,
        requestId: 'req-start',
        type: 'room.start',
        roomId: 'room-001',
        payload: { profileId: 'fixture-work', expectedVersion: 0 },
      },
      {
        protocolVersion: 1,
        requestId: 'req-input',
        type: 'terminal.input',
        roomId: 'room-001',
        runId: 'run-0007',
        payload: { data: 'ls -la\r' },
      },
      {
        protocolVersion: 1,
        requestId: 'req-resize',
        type: 'terminal.resize',
        roomId: 'room-001',
        runId: 'run-0007',
        payload: { cols: 120, rows: 40 },
      },
      {
        protocolVersion: 1,
        requestId: 'req-approve',
        type: 'prompt.respond',
        roomId: 'room-001',
        runId: 'run-0007',
        payload: { promptId: 'prompt-017', option: 'yes', expectedVersion: 42 },
      },
    ];

    for (const cmd of validCommands) {
      expect(validateClientCommand(cmd).ok).toBe(true);
    }

    // Wrong protocol version
    expect(
      validateClientCommand({
        protocolVersion: 2,
        requestId: 'req-bad-ver',
        type: 'engine.resync',
        payload: {},
      }).ok,
    ).toBe(false);

    // Resize out of bounds
    expect(
      validateClientCommand({
        protocolVersion: 1,
        requestId: 'req-bad-resize',
        type: 'terminal.resize',
        roomId: 'room-001',
        runId: 'run-0007',
        payload: { cols: 5, rows: 40 },
      }).ok,
    ).toBe(false);

    // Oversized terminal.input (> 16 KiB)
    expect(
      validateClientCommand({
        protocolVersion: 1,
        requestId: 'req-huge',
        type: 'terminal.input',
        roomId: 'room-001',
        runId: 'run-0007',
        payload: { data: 'x'.repeat(16385) },
      }).ok,
    ).toBe(false);

    // Extra unexpected field
    expect(
      validateClientCommand({
        protocolVersion: 1,
        requestId: 'req-extra',
        type: 'engine.resync',
        payload: { hack: true },
      }).ok,
    ).toBe(false);
  });

  it('applies room patches atomically and rejects stale baseVersion', () => {
    const room = makeRoom();
    const updated = applyRoomPatch(room, {
      baseVersion: 42,
      version: 43,
      changes: {
        status: 'WORKING',
        pendingInput: null,
      },
    });
    expect(updated.version).toBe(43);
    expect(updated.status).toBe('WORKING');
    expect(updated.pendingInput).toBeNull();
    expect(room.pendingInput).not.toBeNull(); // immutable

    expect(() =>
      applyRoomPatch(updated, {
        baseVersion: 42,
        version: 44,
        changes: { status: 'DONE' },
      }),
    ).toThrow(/baseVersion mismatch/);
  });
});
