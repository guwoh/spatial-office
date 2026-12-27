import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import {
  PROTOCOL_VERSION,
  applyRoomPatch,
  validateServerMessage,
  type RoomState,
  type ServerMessage,
} from '@spatial-office/protocol';
import {
  EngineCore,
  RealtimeGateway,
  WS_PROTOCOL_V1,
} from '../../apps/engine/src/index.js';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '../..');
const MOCK_AGENT = path.join(PROJECT_ROOT, 'fixtures/agents/mock-agent.mjs');
const DASHBOARD_DIST = path.join(PROJECT_ROOT, 'apps/dashboard/dist');

interface TestClient {
  ws: WebSocket;
  messages: ServerMessage[];
  rooms: Map<string, RoomState>;
  waitFor: <T extends ServerMessage>(
    predicate: (m: ServerMessage) => m is T,
    timeoutMs?: number,
  ) => Promise<T>;
  sendCmd: (cmd: Record<string, unknown>) => void;
  close: () => Promise<void>;
}

function connectWs(
  wsUrl: string,
  options: {
    headers?: Record<string, string>;
    protocols?: string | string[];
  } = {},
): Promise<TestClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, options.protocols, {
      headers: options.headers,
    });
    const messages: ServerMessage[] = [];
    const rooms = new Map<string, RoomState>();
    const waiters: Array<{
      predicate: (m: ServerMessage) => boolean;
      resolve: (m: ServerMessage) => void;
    }> = [];

    ws.on('message', (data) => {
      const parsed = JSON.parse(data.toString('utf8')) as ServerMessage;
      const valid = validateServerMessage(parsed);
      if (!valid.ok) {
        throw new Error(`Invalid ServerMessage from gateway: ${valid.errors.join('; ')}`);
      }
      messages.push(parsed);

      if (parsed.type === 'engine.snapshot') {
        rooms.clear();
        for (const r of parsed.payload.rooms) {
          rooms.set(r.roomId, r);
        }
      } else if (parsed.type === 'room.created') {
        rooms.set(parsed.payload.room.roomId, parsed.payload.room);
      } else if (parsed.type === 'room.patch') {
        const cur = rooms.get(parsed.roomId);
        if (cur && cur.version === parsed.payload.baseVersion) {
          rooms.set(parsed.roomId, applyRoomPatch(cur, parsed.payload));
        }
      }

      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i]!;
        if (w.predicate(parsed)) {
          waiters.splice(i, 1);
          w.resolve(parsed);
        }
      }
    });

    ws.once('open', () => {
      const client: TestClient = {
        ws,
        messages,
        rooms,
        waitFor<T extends ServerMessage>(
          predicate: (m: ServerMessage) => m is T,
          timeoutMs = 8000,
        ): Promise<T> {
          const existing = messages.find(predicate);
          if (existing) return Promise.resolve(existing);
          return new Promise<T>((res, rej) => {
            const timer = setTimeout(() => {
              rej(new Error(`Timed out after ${timeoutMs}ms waiting for WS message`));
            }, timeoutMs);
            waiters.push({
              predicate,
              resolve: (m) => {
                clearTimeout(timer);
                res(m as T);
              },
            });
          });
        },
        sendCmd(cmd: Record<string, unknown>) {
          ws.send(JSON.stringify({ protocolVersion: PROTOCOL_VERSION, ...cmd }));
        },
        close() {
          return new Promise<void>((res) => {
            if (ws.readyState === WebSocket.CLOSED) {
              res();
              return;
            }
            ws.once('close', () => res());
            ws.close();
          });
        },
      };
      resolve(client);
    });

    ws.once('error', (err) => {
      reject(err);
    });
  });
}

function expectWsUpgradeRejected(
  wsUrl: string,
  options: { headers?: Record<string, string>; protocols?: string | string[] },
): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, options.protocols, {
      headers: options.headers,
    });
    ws.once('unexpected-response', (_req, res) => {
      resolve(res.statusCode ?? 0);
      ws.terminate();
    });
    ws.once('open', () => {
      ws.close();
      reject(new Error('Expected WS upgrade to be rejected, but it opened'));
    });
    ws.once('error', () => {
      // handled by unexpected-response
    });
  });
}

function rawHttpRequest(params: {
  port: number;
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: params.port,
        method: params.method ?? 'GET',
        path: params.path,
        headers: params.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (params.body) req.write(params.body);
    req.end();
  });
}

async function waitForCondition(
  fn: () => boolean,
  timeoutMs = 8000,
  intervalMs = 30,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

describe('P2 Realtime Gateway + Real Terminal Integration', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function createTestServer(opts?: {
    terminalBufferMaxBytes?: number;
    rateLimitMaxCommands?: number;
    maxWsPayloadBytes?: number;
    maxClientBufferedBytes?: number;
  }) {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'spatial-as-p2-'));
    const ws1 = path.join(tmpRoot, 'ws1');
    const ws2 = path.join(tmpRoot, 'ws2');
    const ws3 = path.join(tmpRoot, 'ws3');
    for (const d of [ws1, ws2, ws3]) fs.mkdirSync(d, { recursive: true });

    const engine = new EngineCore({
      dbPath: path.join(tmpRoot, 'engine.sqlite'),
      allowedWorkspaceRoots: [tmpRoot],
      terminalBufferMaxBytes: opts?.terminalBufferMaxBytes,
      profiles: [
        {
          profileId: 'p-shell',
          adapter: 'shell',
          cwd: ws1,
          executable: '/bin/bash',
          args: ['--noprofile', '--norc', '-i'],
        },
        {
          profileId: 'p-work',
          adapter: 'mock',
          cwd: ws2,
          executable: process.execPath,
          args: [
            MOCK_AGENT,
            '--mode',
            'work',
            '--step-ms',
            '40',
            '--steps',
            '3',
            '--task',
            'p2-work',
            '--stay-alive',
          ],
        },
        {
          profileId: 'p-prompt',
          adapter: 'mock',
          cwd: ws3,
          executable: process.execPath,
          args: [
            MOCK_AGENT,
            '--mode',
            'prompt',
            '--step-ms',
            '40',
            '--task',
            'p2-approve',
            '--prompt-id',
            'prompt-p2-1',
          ],
        },
      ],
      rooms: [
        { roomId: 'room-1', agentId: 'a-1', name: 'Shell Room', adapter: 'shell', position: { x: 0, y: 0 } },
        { roomId: 'room-2', agentId: 'a-2', name: 'Work Room', adapter: 'mock', position: { x: 1, y: 0 } },
        { roomId: 'room-3', agentId: 'a-3', name: 'Prompt Room', adapter: 'mock', position: { x: 2, y: 0 } },
      ],
    });

    const gateway = new RealtimeGateway({
      engine,
      host: '127.0.0.1',
      port: 0,
      staticDir: DASHBOARD_DIST,
      heartbeatIntervalMs: 0,
      rateLimitMaxCommands: opts?.rateLimitMaxCommands,
      maxWsPayloadBytes: opts?.maxWsPayloadBytes,
      maxClientBufferedBytes: opts?.maxClientBufferedBytes,
    });

    const address = await gateway.start();

    cleanups.push(async () => {
      await gateway.stop();
      await engine.shutdown();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    return { engine, gateway, address, token: gateway.getAuthToken() };
  }

  it('enforces loopback binding, Host/Origin checks, auth, bootstrap cookie, rate limits, and payload caps', async () => {
    const { engine, gateway, address, token } = await createTestServer({
      rateLimitMaxCommands: 4,
      maxWsPayloadBytes: 2048,
    });

    // 1. Refuses non-loopback host
    expect(
      () => new RealtimeGateway({ engine, host: '0.0.0.0', port: 0 }),
    ).toThrow(/non-loopback/i);
    expect(address.host).toBe('127.0.0.1');

    // 2. Unauthenticated WS upgrade -> 401
    expect(await expectWsUpgradeRejected(address.wsUrl, {})).toBe(401);

    // 3. Wrong Bearer token -> 401
    expect(
      await expectWsUpgradeRejected(address.wsUrl, {
        headers: { Authorization: 'Bearer wrong-token-0000' },
      }),
    ).toBe(401);

    // 4. Bad Origin header -> 403
    expect(
      await expectWsUpgradeRejected(address.wsUrl, {
        headers: {
          Authorization: `Bearer ${token}`,
          Origin: 'https://evil.example',
        },
      }),
    ).toBe(403);

    // 5. Bad Host header -> 403
    const badHostRes = await rawHttpRequest({
      port: address.port,
      path: '/api/health',
      headers: { Host: 'evil.local:47831' },
    });
    expect(badHostRes.statusCode).toBe(403);

    // 6. Unauthenticated REST -> 401; /api/health never leaks token
    const healthRes = await rawHttpRequest({
      port: address.port,
      path: '/api/health',
    });
    expect(healthRes.statusCode).toBe(200);
    expect(healthRes.body).not.toContain(token);

    const unauthRooms = await rawHttpRequest({
      port: address.port,
      path: '/api/rooms',
    });
    expect(unauthRooms.statusCode).toBe(401);

    // 7. Same-origin browser bootstrap cookie flow
    const indexRes = await rawHttpRequest({
      port: address.port,
      path: '/',
    });
    expect(indexRes.statusCode).toBe(200);
    const setCookie = indexRes.headers['set-cookie']?.[0] ?? '';
    expect(setCookie).toContain('sas_session=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');

    const cookiePair = setCookie.split(';')[0]!;
    const bootRes = await rawHttpRequest({
      port: address.port,
      path: '/api/auth/bootstrap',
      headers: {
        Cookie: cookiePair,
        Origin: address.baseUrl,
        'Sec-Fetch-Site': 'same-origin',
      },
    });
    expect(bootRes.statusCode).toBe(200);
    expect(JSON.parse(bootRes.body).token).toBe(token);

    // 8. Bootstrap without cookie -> 401
    const bootUnauth = await rawHttpRequest({
      port: address.port,
      path: '/api/auth/bootstrap',
    });
    expect(bootUnauth.statusCode).toBe(401);

    // 9. Path traversal denied
    const traversal = await rawHttpRequest({
      port: address.port,
      path: '/..%2f..%2fpackage.json',
    });
    expect([403, 404]).toContain(traversal.statusCode);

    // 10. Invalid JSON / unknown field / rate limit / oversized WS frame
    const client = await connectWs(address.wsUrl, {
      headers: { Authorization: `Bearer ${token}`, Origin: address.baseUrl },
    });
    cleanups.push(() => client.close());

    await client.waitFor((m): m is Extract<ServerMessage, { type: 'engine.snapshot' }> => m.type === 'engine.snapshot');

    // Malformed JSON
    client.ws.send('{not-json');
    const badJsonRes = await client.waitFor(
      (m): m is Extract<ServerMessage, { type: 'command.result' }> =>
        m.type === 'command.result' && m.payload.code === 'INVALID_SCHEMA',
    );
    expect(badJsonRes.payload.ok).toBe(false);

    // Unknown field rejected by strict schema
    client.sendCmd({
      type: 'engine.resync',
      requestId: 'req-extra',
      payload: { unexpectedField: 123 },
    });
    const extraFieldRes = await client.waitFor(
      (m): m is Extract<ServerMessage, { type: 'command.result' }> =>
        m.type === 'command.result' && m.payload.requestId === 'req-extra',
    );
    expect(extraFieldRes.payload.code).toBe('INVALID_SCHEMA');

    // Rate limiting (limit=4)
    for (let i = 1; i <= 5; i += 1) {
      client.sendCmd({
        type: 'engine.resync',
        requestId: `req-rl-${i}`,
        payload: {},
      });
    }
    const rlRes = await client.waitFor(
      (m): m is Extract<ServerMessage, { type: 'command.result' }> =>
        m.type === 'command.result' && m.payload.requestId === 'req-rl-5',
    );
    expect(rlRes.payload.code).toBe('RATE_LIMITED');

    // Oversized frame closes socket cleanly without crashing gateway
    const closedPromise = new Promise<number>((res) => {
      client.ws.once('close', (code) => res(code));
    });
    client.ws.send('x'.repeat(4096));
    const closeCode = await closedPromise;
    expect(closeCode).toBe(1009);
    expect(gateway.connectedClientCount()).toBe(0);
  });

  it('streams snapshots, deltas, scoped terminal I/O, ANSI, resize, prompt approval, dedupe, and reconnect across two WS clients', async () => {
    const { engine, address, token } = await createTestServer();

    const clientA = await connectWs(address.wsUrl, {
      headers: { Authorization: `Bearer ${token}`, 'X-Client-Id': 'client-A' },
    });
    const clientB = await connectWs(address.wsUrl, {
      protocols: [WS_PROTOCOL_V1, `auth.${token}`],
      headers: { 'X-Client-Id': 'client-B' },
    });
    cleanups.push(() => clientA.close(), () => clientB.close());

    const snapA = await clientA.waitFor(
      (m): m is Extract<ServerMessage, { type: 'engine.snapshot' }> =>
        m.type === 'engine.snapshot',
    );
    const snapB = await clientB.waitFor(
      (m): m is Extract<ServerMessage, { type: 'engine.snapshot' }> =>
        m.type === 'engine.snapshot',
    );
    expect(snapA.payload.rooms).toHaveLength(3);
    expect(snapB.payload.rooms).toHaveLength(3);

    // Start room-1 (real bash PTY) via clientA
    const room1Init = clientA.rooms.get('room-1')!;
    clientA.sendCmd({
      type: 'room.start',
      requestId: 'start-r1',
      roomId: 'room-1',
      payload: { profileId: 'p-shell', expectedVersion: room1Init.version },
    });
    const startR1Res = await clientA.waitFor(
      (m): m is Extract<ServerMessage, { type: 'command.result' }> =>
        m.type === 'command.result' && m.payload.requestId === 'start-r1',
    );
    expect(startR1Res.payload.ok).toBe(true);

    // Duplicate requestId returns cached receipt without re-executing
    clientA.sendCmd({
      type: 'room.start',
      requestId: 'start-r1',
      roomId: 'room-1',
      payload: { profileId: 'p-shell', expectedVersion: room1Init.version },
    });
    await waitForCondition(
      () =>
        clientA.messages.filter(
          (m) => m.type === 'command.result' && m.payload.requestId === 'start-r1',
        ).length === 2,
    );

    // Wait for both clients to observe room-1 RUNNING via room.patch
    await waitForCondition(
      () =>
        clientA.rooms.get('room-1')?.process.status === 'RUNNING' &&
        clientB.rooms.get('room-1')?.process.status === 'RUNNING',
    );

    const runId1 = clientA.rooms.get('room-1')!.runId!;
    const pid1 = clientA.rooms.get('room-1')!.process.pid!;
    expect(pid1).toBeGreaterThan(0);

    // Client A subscribes to room-1 terminal; Client B does NOT subscribe
    clientA.sendCmd({
      type: 'terminal.subscribe',
      requestId: 'sub-r1',
      roomId: 'room-1',
      runId: runId1,
      payload: {},
    });
    const termSnapA = await clientA.waitFor(
      (m): m is Extract<ServerMessage, { type: 'terminal.snapshot' }> =>
        m.type === 'terminal.snapshot' && m.roomId === 'room-1',
    );
    expect(termSnapA.payload.format).toBe('ansi');

    // Send real shell command with raw ANSI escape sequence
    clientA.sendCmd({
      type: 'terminal.input',
      requestId: 'in-ansi',
      roomId: 'room-1',
      runId: runId1,
      payload: { data: "printf '\\033[32mP2_ANSI_OK\\033[0m\\n'\n" },
    });

    const collectRoom1Output = () =>
      termSnapA.payload.data +
      clientA.messages
        .filter(
          (m): m is Extract<ServerMessage, { type: 'terminal.output' }> =>
            m.type === 'terminal.output' && m.roomId === 'room-1',
        )
        .map((m) => m.payload.data)
        .join('');

    await waitForCondition(() => collectRoom1Output().includes('\x1b[32mP2_ANSI_OK\x1b[0m'));

    // Resize real PTY and verify via `stty size`
    clientA.sendCmd({
      type: 'terminal.resize',
      requestId: 'resize-r1',
      roomId: 'room-1',
      runId: runId1,
      payload: { cols: 111, rows: 37 },
    });
    const resizeRes = await clientA.waitFor(
      (m): m is Extract<ServerMessage, { type: 'command.result' }> =>
        m.type === 'command.result' && m.payload.requestId === 'resize-r1',
    );
    expect(resizeRes.payload.ok).toBe(true);

    clientA.sendCmd({
      type: 'terminal.input',
      requestId: 'in-stty',
      roomId: 'room-1',
      runId: runId1,
      payload: { data: 'stty size\n' },
    });
    await waitForCondition(() => collectRoom1Output().includes('37 111'));

    // HARD REQUIREMENT: Client B (unsubscribed) received ZERO terminal messages!
    const clientBTerminalMsgs = clientB.messages.filter(
      (m) =>
        m.type === 'terminal.output' ||
        m.type === 'terminal.snapshot' ||
        m.type === 'terminal.gap',
    );
    expect(clientBTerminalMsgs).toHaveLength(0);

    // Record last outputSeq, unsubscribe Client A, generate more output, verify no output while unsubscribed, then replay!
    const lastSeqBeforeUnsub = Math.max(
      termSnapA.payload.throughSeq,
      ...clientA.messages
        .filter(
          (m): m is Extract<ServerMessage, { type: 'terminal.output' }> =>
            m.type === 'terminal.output' && m.roomId === 'room-1',
        )
        .map((m) => m.payload.outputSeq),
    );

    clientA.sendCmd({
      type: 'terminal.unsubscribe',
      requestId: 'unsub-r1',
      roomId: 'room-1',
      payload: {},
    });
    await clientA.waitFor(
      (m): m is Extract<ServerMessage, { type: 'command.result' }> =>
        m.type === 'command.result' && m.payload.requestId === 'unsub-r1',
    );

    const countBeforeSilent = clientA.messages.filter(
      (m) => m.type === 'terminal.output' && m.roomId === 'room-1',
    ).length;

    // Trigger output directly via engine while unsubscribed
    engine.sendInput({ roomId: 'room-1', runId: runId1, data: 'echo REPLAY_MARKER_42\n' });
    await new Promise((r) => setTimeout(r, 250));

    const countWhileUnsub = clientA.messages.filter(
      (m) => m.type === 'terminal.output' && m.roomId === 'room-1',
    ).length;
    expect(countWhileUnsub).toBe(countBeforeSilent);

    // Re-subscribe with lastOutputSeq -> replays missed marker
    clientA.sendCmd({
      type: 'terminal.subscribe',
      requestId: 'resub-r1',
      roomId: 'room-1',
      runId: runId1,
      payload: { lastOutputSeq: lastSeqBeforeUnsub },
    });
    await waitForCondition(() => collectRoom1Output().includes('REPLAY_MARKER_42'));

    // Disconnect Client A and reconnect -> room-1 session & PID survive unchanged!
    await clientA.close();
    const clientA2 = await connectWs(address.wsUrl, {
      headers: { Authorization: `Bearer ${token}`, 'X-Client-Id': 'client-A2' },
    });
    cleanups.push(() => clientA2.close());

    const snapA2 = await clientA2.waitFor(
      (m): m is Extract<ServerMessage, { type: 'engine.snapshot' }> =>
        m.type === 'engine.snapshot',
    );
    const reconnectedRoom1 = snapA2.payload.rooms.find((r) => r.roomId === 'room-1')!;
    expect(reconnectedRoom1.runId).toBe(runId1);
    expect(reconnectedRoom1.process.pid).toBe(pid1);
    expect(reconnectedRoom1.process.status).toBe('RUNNING');

    // Controlled prompt approval on room-3 (A11)
    const room3Init = clientB.rooms.get('room-3')!;
    clientB.sendCmd({
      type: 'room.start',
      requestId: 'start-r3',
      roomId: 'room-3',
      payload: { profileId: 'p-prompt', expectedVersion: room3Init.version },
    });
    await waitForCondition(
      () => clientB.rooms.get('room-3')?.status === 'WAITING_INPUT',
    );
    const r3Waiting = clientB.rooms.get('room-3')!;
    expect(r3Waiting.pendingInput?.id).toBe('prompt-p2-1');

    // Reject invalid option
    clientB.sendCmd({
      type: 'prompt.respond',
      requestId: 'pr-bad-opt',
      roomId: 'room-3',
      runId: r3Waiting.runId!,
      payload: {
        promptId: 'prompt-p2-1',
        option: 'maybe',
        expectedVersion: r3Waiting.version,
      },
    });
    const badOptRes = await clientB.waitFor(
      (m): m is Extract<ServerMessage, { type: 'command.result' }> =>
        m.type === 'command.result' && m.payload.requestId === 'pr-bad-opt',
    );
    expect(badOptRes.payload.code).toBe('INVALID_OPTION');

    // Reject stale promptId
    clientB.sendCmd({
      type: 'prompt.respond',
      requestId: 'pr-bad-id',
      roomId: 'room-3',
      runId: r3Waiting.runId!,
      payload: {
        promptId: 'prompt-wrong',
        option: 'yes',
        expectedVersion: r3Waiting.version,
      },
    });
    const badIdRes = await clientB.waitFor(
      (m): m is Extract<ServerMessage, { type: 'command.result' }> =>
        m.type === 'command.result' && m.payload.requestId === 'pr-bad-id',
    );
    expect(badIdRes.payload.code).toBe('STALE_PROMPT');

    // Valid approval succeeds once and transitions room-3 to DONE
    clientB.sendCmd({
      type: 'prompt.respond',
      requestId: 'pr-ok',
      roomId: 'room-3',
      runId: r3Waiting.runId!,
      payload: {
        promptId: 'prompt-p2-1',
        option: 'yes',
        expectedVersion: r3Waiting.version,
      },
    });
    const okPromptRes = await clientB.waitFor(
      (m): m is Extract<ServerMessage, { type: 'command.result' }> =>
        m.type === 'command.result' && m.payload.requestId === 'pr-ok',
    );
    expect(okPromptRes.payload.ok).toBe(true);

    await waitForCondition(() => clientB.rooms.get('room-3')?.status === 'DONE');
  });

  it('detects ring-buffer eviction gap and handles slow-client backpressure without blocking healthy clients', async () => {
    const { engine, gateway, address, token } = await createTestServer({
      terminalBufferMaxBytes: 512,
      maxClientBufferedBytes: 64,
    });

    await engine.startRoom({ roomId: 'room-1', profileId: 'p-shell' });
    await waitForCondition(
      () => engine.getRoomState('room-1')?.process.status === 'RUNNING',
    );
    const runId = engine.getRoomState('room-1')!.runId!;

    // Overflow the 512-byte ring buffer across multiple writes so earliest chunks are evicted
    engine.sendInput({
      roomId: 'room-1',
      runId,
      data: 'for i in $(seq 1 40); do echo "LINE_${i}_PADDING_0123456789ABCDEF"; done\n',
    });
    await waitForCondition(
      () => (engine.replayTerminalAfter('room-1', 0)?.replay.gap ?? false) === true,
    );

    const client = await connectWs(address.wsUrl, {
      headers: { Authorization: `Bearer ${token}` },
    });
    cleanups.push(() => client.close());

    await client.waitFor(
      (m): m is Extract<ServerMessage, { type: 'engine.snapshot' }> =>
        m.type === 'engine.snapshot',
    );

    // Subscribe with stale lastOutputSeq=0 -> server emits terminal.gap
    client.sendCmd({
      type: 'terminal.subscribe',
      requestId: 'sub-gap',
      roomId: 'room-1',
      runId,
      payload: { lastOutputSeq: 0 },
    });
    const gapMsg = await client.waitFor(
      (m): m is Extract<ServerMessage, { type: 'terminal.gap' }> =>
        m.type === 'terminal.gap' && m.roomId === 'room-1',
    );
    expect(gapMsg.payload.reason).toBe('buffer-evicted');

    // Re-subscribe without lastOutputSeq -> fresh snapshot with truncated=true
    client.sendCmd({
      type: 'terminal.subscribe',
      requestId: 'sub-fresh',
      roomId: 'room-1',
      runId,
      payload: {},
    });
    const freshSnap = await client.waitFor(
      (m): m is Extract<ServerMessage, { type: 'terminal.snapshot' }> =>
        m.type === 'terminal.snapshot' && m.roomId === 'room-1',
    );
    expect(freshSnap.payload.truncated).toBe(true);

    // Backpressure test: connect a second healthy client and simulate saturated bufferedAmount on client 1
    const healthy = await connectWs(address.wsUrl, {
      headers: { Authorization: `Bearer ${token}` },
    });
    cleanups.push(() => healthy.close());
    await healthy.waitFor(
      (m): m is Extract<ServerMessage, { type: 'engine.snapshot' }> =>
        m.type === 'engine.snapshot',
    );
    healthy.sendCmd({
      type: 'terminal.subscribe',
      requestId: 'sub-healthy',
      roomId: 'room-1',
      runId,
      payload: {},
    });
    await healthy.waitFor(
      (m): m is Extract<ServerMessage, { type: 'terminal.snapshot' }> =>
        m.type === 'terminal.snapshot',
    );

    // Simulate slow client socket backpressure on server side (> 64 bytes, <= 256 bytes)
    const serverClients = (gateway as unknown as { clients: Map<WebSocket, unknown> }).clients;
    const firstServerWs = Array.from(serverClients.keys())[0]!;
    Object.defineProperty(firstServerWs, 'bufferedAmount', {
      configurable: true,
      get: () => 128,
    });

    engine.sendInput({ roomId: 'room-1', runId, data: 'echo BACKPRESSURE_HEALTHY_OK\n' });

    const bpGap = await client.waitFor(
      (m): m is Extract<ServerMessage, { type: 'terminal.gap' }> =>
        m.type === 'terminal.gap' && m.payload.reason === 'slow-client-backpressure',
    );
    expect(bpGap.payload.reason).toBe('slow-client-backpressure');

    // Healthy client still receives the output uninterrupted
    await waitForCondition(() =>
      healthy.messages
        .filter(
          (m): m is Extract<ServerMessage, { type: 'terminal.output' }> =>
            m.type === 'terminal.output',
        )
        .map((m) => m.payload.data)
        .join('')
        .includes('BACKPRESSURE_HEALTHY_OK'),
    );
  });
});
