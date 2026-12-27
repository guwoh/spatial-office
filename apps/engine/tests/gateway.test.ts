import { describe, expect, it } from 'vitest';
import { applyRoomPatch, type RoomState } from '@spatial-office/protocol';
import {
  SlidingWindowRateLimiter,
  assertLoopbackHost,
  buildAllowedOrigins,
  computeRoomPatchChanges,
  extractBearerToken,
  extractWsProtocolToken,
  isAllowedHostHeader,
  isAllowedOriginHeader,
  parseCookies,
  redactSecrets,
  timingSafeTokenEqual,
} from '../src/index.js';

describe('Gateway security & patch diff utilities', () => {
  it('enforces loopback-only host binding', () => {
    expect(assertLoopbackHost('127.0.0.1')).toBe('127.0.0.1');
    expect(assertLoopbackHost('localhost')).toBe('127.0.0.1');
    expect(assertLoopbackHost('::1')).toBe('::1');
    expect(() => assertLoopbackHost('0.0.0.0')).toThrow(/non-loopback/i);
    expect(() => assertLoopbackHost('::')).toThrow(/non-loopback/i);
    expect(() => assertLoopbackHost('192.168.1.50')).toThrow(/non-loopback/i);
  });

  it('validates Host and Origin headers strictly against bound loopback port', () => {
    expect(isAllowedHostHeader('127.0.0.1:47831', 47831)).toBe(true);
    expect(isAllowedHostHeader('localhost:47831', 47831)).toBe(true);
    expect(isAllowedHostHeader('[::1]:47831', 47831)).toBe(true);
    expect(isAllowedHostHeader('127.0.0.1:9999', 47831)).toBe(false);
    expect(isAllowedHostHeader('evil.example:47831', 47831)).toBe(false);
    expect(isAllowedHostHeader(undefined, 47831)).toBe(false);

    const origins = buildAllowedOrigins(47831);
    expect(isAllowedOriginHeader('http://127.0.0.1:47831', origins)).toBe(true);
    expect(isAllowedOriginHeader('http://localhost:47831', origins)).toBe(true);
    expect(isAllowedOriginHeader(undefined, origins)).toBe(true);
    expect(isAllowedOriginHeader('https://evil.example', origins)).toBe(false);
    expect(isAllowedOriginHeader('http://127.0.0.1:9999', origins)).toBe(false);
    expect(isAllowedOriginHeader('null', origins)).toBe(false);
  });

  it('extracts tokens safely and redacts secrets', () => {
    expect(extractBearerToken('Bearer abc123def456')).toBe('abc123def456');
    expect(extractBearerToken('Basic xyz')).toBeNull();

    const proto = extractWsProtocolToken('spatial-office.v1, auth.secretToken999');
    expect(proto.hasV1Protocol).toBe(true);
    expect(proto.token).toBe('secretToken999');

    const cookies = parseCookies('foo=bar; sas_session=tok%20123');
    expect(cookies.sas_session).toBe('tok 123');

    expect(timingSafeTokenEqual('abcdef123456', 'abcdef123456')).toBe(true);
    expect(timingSafeTokenEqual('abcdef123456', 'abcdef123457')).toBe(false);
    expect(timingSafeTokenEqual('short', 'longer')).toBe(false);

    expect(redactSecrets('failed with token=supersecret12345', ['supersecret12345'])).toBe(
      'failed with token=[REDACTED]',
    );
  });

  it('enforces sliding window rate limits', () => {
    const limiter = new SlidingWindowRateLimiter(3, 1000);
    expect(limiter.allow(1000)).toBe(true);
    expect(limiter.allow(1100)).toBe(true);
    expect(limiter.allow(1200)).toBe(true);
    expect(limiter.allow(1300)).toBe(false);
    expect(limiter.allow(2001)).toBe(true);
  });

  it('computes minimal RoomPatchChanges that roundtrip cleanly with applyRoomPatch', () => {
    const prev: RoomState = {
      roomId: 'room-001',
      agentId: 'agent-1',
      runId: 'run-1',
      name: 'Room 1',
      adapter: 'mock',
      version: 5,
      status: 'WAITING_INPUT',
      statusReason: 'prompt-detected',
      process: {
        pid: 1234,
        status: 'RUNNING',
        startedAt: '2026-12-24T00:00:00.000Z',
        exitCode: null,
      },
      task: {
        id: 'task-1',
        name: 'Build',
        status: 'WAITING_INPUT',
        startedAt: '2026-12-24T00:00:01.000Z',
        progress: 50,
      },
      activity: {
        lastOutputAt: '2026-12-24T00:00:02.000Z',
        lastFileChangeAt: null,
        lastHeartbeatAt: null,
        filesChanged: 1,
        stallSuspected: false,
      },
      pendingInput: {
        id: 'prompt-1',
        kind: 'CONFIRMATION',
        message: 'Proceed?',
        options: ['yes', 'no'],
        detectedAt: '2026-12-24T00:00:02.000Z',
      },
      position: { x: 0, y: 0 },
    };

    const next: RoomState = {
      ...prev,
      version: 6,
      status: 'WORKING',
      statusReason: 'prompt-answered',
      pendingInput: null,
      task: { ...prev.task, status: 'RUNNING', progress: 75 },
    };

    const changes = computeRoomPatchChanges(prev, next);
    expect(changes.pendingInput).toBeNull();
    expect(changes.status).toBe('WORKING');
    expect(changes.process).toBeUndefined();

    const applied = applyRoomPatch(prev, {
      baseVersion: prev.version,
      version: next.version,
      changes,
    });
    expect(applied).toEqual(next);
  });
});
