import crypto from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import {
  PROTOCOL_VERSION,
  validateClientCommand,
  validateCreateRoomRequest,
  validateUpdateRoomRequest,
  type ClientCommand,
  type CommandResultCode,
  type RoomState,
  type ServerMessage,
} from '@spatial-office/protocol';
import { WebSocket, WebSocketServer } from 'ws';
import type { EngineCore } from '../engine.js';
import type {
  DagScheduler,
  MissionSnapshot,
} from '../orchestration/dag-scheduler.js';
import type { StateTransitionRecord } from '../state/room-state-machine.js';
import type { TerminalChunkEntry } from '../terminal/ring-buffer.js';
import { WorkspaceService } from '../workspaces/workspace-service.js';
import { computeRoomPatchChanges } from './patch-diff.js';
import {
  SESSION_COOKIE_NAME,
  SlidingWindowRateLimiter,
  WS_PROTOCOL_V1,
  assertLoopbackHost,
  buildAllowedHosts,
  buildAllowedOrigins,
  extractBearerToken,
  extractWsProtocolToken,
  generateSessionToken,
  isAllowedHostHeader,
  isAllowedOriginHeader,
  parseCookies,
  redactSecrets,
  timingSafeTokenEqual,
} from './security.js';

export interface RealtimeGatewayOptions {
  engine: EngineCore;
  scheduler?: DagScheduler;
  workspaceService?: WorkspaceService;
  host?: string;
  port?: number;
  authToken?: string;
  staticDir?: string;
  heartbeatIntervalMs?: number;
  maxWsPayloadBytes?: number;
  maxHttpBodyBytes?: number;
  maxClientBufferedBytes?: number;
  rateLimitMaxCommands?: number;
  rateLimitWindowMs?: number;
  requestDedupeTtlMs?: number;
  requestDedupeMaxEntries?: number;
  allowedOrigins?: string[];
}

interface TerminalSubscription {
  runId: string;
  lastSentSeq: number;
  gapNotified: boolean;
}

interface DedupeEntry {
  ok: boolean;
  code: CommandResultCode;
  message: string;
  roomId?: string;
  runId?: string | null;
  expiresAt: number;
}

interface ClientSession {
  clientId: string;
  ws: WebSocket;
  subscribedRooms: Map<string, TerminalSubscription>;
  rateLimiter: SlidingWindowRateLimiter;
  requestCache: Map<string, DedupeEntry>;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

/**
 * Loopback-only HTTP + WebSocket Realtime Gateway (Protocol v1).
 * Zero LLM calls. Enforces loopback binding, Host/Origin validation,
 * per-boot session token authentication, strict schema validation,
 * requestId deduplication, rate/frame limits, scoped terminal streaming,
 * and bounded slow-client backpressure shedding.
 */
export class RealtimeGateway {
  private readonly engine: EngineCore;
  private readonly scheduler: DagScheduler | null;
  private readonly workspaceService: WorkspaceService;
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly authToken: string;
  private readonly staticDir: string | null;
  private readonly heartbeatIntervalMs: number;
  private readonly maxWsPayloadBytes: number;
  private readonly maxHttpBodyBytes: number;
  private readonly maxClientBufferedBytes: number;
  private readonly rateLimitMaxCommands: number;
  private readonly rateLimitWindowMs: number;
  private readonly requestDedupeTtlMs: number;
  private readonly requestDedupeMaxEntries: number;
  private readonly extraAllowedOrigins: string[];

  private httpServer: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private boundPort = 0;
  private allowedHosts = new Set<string>();
  private allowedOrigins = new Set<string>();
  private sequence = 0;
  private eventCounter = 0;
  private startedAtMs = Date.now();
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private removeEngineListener: (() => void) | null = null;
  private removeSchedulerListener: (() => void) | null = null;

  private readonly clients = new Map<WebSocket, ClientSession>();
  private readonly lastRoomStates = new Map<string, RoomState>();

  constructor(options: RealtimeGatewayOptions) {
    this.engine = options.engine;
    this.scheduler = options.scheduler ?? null;
    const roots = this.engine.getAllowedWorkspaceRoots();
    this.workspaceService =
      options.workspaceService ??
      new WorkspaceService({
        allowedRoots: roots,
        defaultWorkspaceRoot: roots[0] ?? process.cwd(),
      });
    this.host = assertLoopbackHost(options.host ?? '127.0.0.1');
    this.requestedPort = options.port ?? 47831;
    this.authToken = options.authToken ?? generateSessionToken();
    this.staticDir = options.staticDir ? path.resolve(options.staticDir) : null;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 15000;
    this.maxWsPayloadBytes = options.maxWsPayloadBytes ?? 65536;
    this.maxHttpBodyBytes = options.maxHttpBodyBytes ?? 65536;
    this.maxClientBufferedBytes = options.maxClientBufferedBytes ?? 262144;
    this.rateLimitMaxCommands = options.rateLimitMaxCommands ?? 120;
    this.rateLimitWindowMs = options.rateLimitWindowMs ?? 10000;
    this.requestDedupeTtlMs = options.requestDedupeTtlMs ?? 60000;
    this.requestDedupeMaxEntries = options.requestDedupeMaxEntries ?? 500;
    this.extraAllowedOrigins = options.allowedOrigins ?? [];

    for (const room of this.engine.listRooms()) {
      this.lastRoomStates.set(room.roomId, structuredClone(room));
    }
  }

  getAuthToken(): string {
    return this.authToken;
  }

  getBoundAddress(): { host: string; port: number; baseUrl: string; wsUrl: string } {
    return {
      host: this.host,
      port: this.boundPort,
      baseUrl: `http://${this.host}:${this.boundPort}`,
      wsUrl: `ws://${this.host}:${this.boundPort}/ws`,
    };
  }

  getSequence(): number {
    return this.sequence;
  }

  disconnectAllClients(code = 1012, reason = 'reconnect-test'): void {
    for (const ws of this.clients.keys()) {
      try {
        ws.close(code, reason);
      } catch {
        // ignore close race
      }
    }
  }

  connectedClientCount(): number {
    return this.clients.size;
  }

  async start(): Promise<{ host: string; port: number; baseUrl: string; wsUrl: string }> {
    if (this.httpServer) {
      return this.getBoundAddress();
    }

    this.startedAtMs = Date.now();
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: this.maxWsPayloadBytes,
      handleProtocols: (protocols) => {
        if (protocols.has(WS_PROTOCOL_V1)) {
          return WS_PROTOCOL_V1;
        }
        return false;
      },
    });

    this.httpServer = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          this.sendJson(res, 500, {
            ok: false,
            code: 'INTERNAL_ERROR',
            message: this.sanitizeMessage(
              err instanceof Error ? err.message : 'Internal server error',
            ),
          });
        } else {
          res.end();
        }
      });
    });

    this.httpServer.on('upgrade', (req, socket, head) => {
      try {
        this.handleWsUpgrade(req, socket, head);
      } catch {
        this.rejectUpgrade(socket, 400, 'Bad Request');
      }
    });

    await new Promise<void>((resolve, reject) => {
      const server = this.httpServer!;
      server.once('error', reject);
      server.listen(this.requestedPort, this.host, () => {
        server.off('error', reject);
        resolve();
      });
    });

    const addr = this.httpServer.address() as AddressInfo;
    this.boundPort = addr.port;
    this.allowedHosts = buildAllowedHosts(this.boundPort, this.extraAllowedOrigins);
    this.allowedOrigins = buildAllowedOrigins(this.boundPort, this.extraAllowedOrigins);

    // Subscribe to Engine events
    this.removeEngineListener = this.engine.addListener({
      onRoomCreated: (state) => this.handleRoomCreated(state),
      onRoomRemoved: (roomId) => this.handleRoomRemoved(roomId),
      onRoomTransition: (record, state) => this.handleRoomTransition(record, state),
      onTerminalOutput: (ev) => this.handleTerminalOutput(ev),
    });

    if (this.scheduler) {
      this.removeSchedulerListener = this.scheduler.addListener({
        onMissionPatch: (snapshot) => this.handleMissionPatch(snapshot),
      });
    }

    if (this.heartbeatIntervalMs > 0) {
      this.heartbeatTimer = setInterval(() => {
        this.broadcastHeartbeat();
      }, this.heartbeatIntervalMs);
      this.heartbeatTimer.unref();
    }

    return this.getBoundAddress();
  }

  async stop(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.removeEngineListener) {
      this.removeEngineListener();
      this.removeEngineListener = null;
    }
    if (this.removeSchedulerListener) {
      this.removeSchedulerListener();
      this.removeSchedulerListener = null;
    }

    for (const [ws] of this.clients) {
      try {
        ws.close(1001, 'server-shutdown');
      } catch {
        // ignore
      }
    }
    this.clients.clear();

    if (this.wss) {
      await new Promise<void>((resolve) => {
        this.wss!.close(() => resolve());
      });
      this.wss = null;
    }

    if (this.httpServer) {
      await new Promise<void>((resolve) => {
        this.httpServer!.close(() => resolve());
      });
      this.httpServer = null;
    }
  }

  private nextEventId(): string {
    this.eventCounter += 1;
    return `evt-${this.engine.engineInstanceId.slice(-4)}-${this.eventCounter}`;
  }

  private nextSequence(): number {
    this.sequence += 1;
    return this.sequence;
  }

  private sanitizeMessage(msg: string): string {
    return redactSecrets(msg, [this.authToken]);
  }

  private sendJson(
    res: ServerResponse,
    statusCode: number,
    body: Record<string, unknown>,
    extraHeaders: Record<string, string> = {},
  ): void {
    const payload = JSON.stringify(body);
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    });
    res.end(payload);
  }

  private isAuthenticatedHttpRequest(req: IncomingMessage): boolean {
    const bearer = extractBearerToken(req.headers.authorization);
    if (bearer && timingSafeTokenEqual(bearer, this.authToken)) {
      return true;
    }
    const cookies = parseCookies(req.headers.cookie);
    const cookieToken = cookies[SESSION_COOKIE_NAME];
    if (cookieToken && timingSafeTokenEqual(cookieToken, this.authToken)) {
      // Cookie auth is only valid when Origin (if present) is same-origin
      if (isAllowedOriginHeader(req.headers.origin, this.allowedOrigins)) {
        return true;
      }
    }
    return false;
  }

  private async readJsonBody(req: IncomingMessage): Promise<unknown> {
    return new Promise((resolve, reject) => {
      let total = 0;
      const chunks: Buffer[] = [];
      let aborted = false;

      req.on('data', (chunk: Buffer) => {
        if (aborted) return;
        total += chunk.length;
        if (total > this.maxHttpBodyBytes) {
          aborted = true;
          reject(new Error('PAYLOAD_TOO_LARGE'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });

      req.on('end', () => {
        if (aborted) return;
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        if (!raw) {
          resolve({});
          return;
        }
        try {
          resolve(JSON.parse(raw));
        } catch {
          reject(new Error('INVALID_JSON'));
        }
      });

      req.on('error', (err) => {
        if (!aborted) reject(err);
      });
    });
  }

  private async handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (!isAllowedHostHeader(req.headers.host, this.boundPort, this.allowedHosts)) {
      this.sendJson(res, 403, {
        ok: false,
        code: 'BAD_ORIGIN',
        message: 'Forbidden Host header',
      });
      return;
    }

    if (!isAllowedOriginHeader(req.headers.origin, this.allowedOrigins)) {
      this.sendJson(res, 403, {
        ok: false,
        code: 'BAD_ORIGIN',
        message: 'Forbidden Origin header',
      });
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://${this.host}:${this.boundPort}`);
    } catch {
      this.sendJson(res, 400, {
        ok: false,
        code: 'INVALID_SCHEMA',
        message: 'Malformed request URL',
      });
      return;
    }
    const pathname = url.pathname;

    // Health endpoint (loopback + valid Host, no secrets)
    if (method === 'GET' && pathname === '/api/health') {
      this.sendJson(res, 200, {
        ok: true,
        engineInstanceId: this.engine.engineInstanceId,
        protocolVersion: PROTOCOL_VERSION,
        uptimeMs: Date.now() - this.startedAtMs,
        roomsCount: this.engine.listRooms().length,
        activeSessions: this.engine.activeSessionCount(),
      });
      return;
    }

    // Same-origin browser auth bootstrap
    if (method === 'GET' && pathname === '/api/auth/bootstrap') {
      const cookies = parseCookies(req.headers.cookie);
      const cookieToken = cookies[SESSION_COOKIE_NAME];
      const secFetchSite = req.headers['sec-fetch-site'];
      const validFetchSite =
        secFetchSite === undefined ||
        secFetchSite === 'same-origin' ||
        secFetchSite === 'none';

      if (
        !validFetchSite ||
        !cookieToken ||
        !timingSafeTokenEqual(cookieToken, this.authToken)
      ) {
        this.sendJson(res, 401, {
          ok: false,
          code: 'UNAUTHORIZED',
          message: 'Valid same-origin session cookie required',
        });
        return;
      }

      this.sendJson(res, 200, {
        ok: true,
        token: this.authToken,
        engineInstanceId: this.engine.engineInstanceId,
        protocolVersion: PROTOCOL_VERSION,
      });
      return;
    }

    // Authenticated REST API routes
    if (pathname.startsWith('/api/')) {
      if (!this.isAuthenticatedHttpRequest(req)) {
        this.sendJson(res, 401, {
          ok: false,
          code: 'UNAUTHORIZED',
          message: 'Authentication required',
        });
        return;
      }

      await this.handleApiRoute(method, pathname, url, req, res);
      return;
    }

    // Static dashboard serving (same-origin)
    if (method === 'GET' || method === 'HEAD') {
      this.serveStaticAsset(pathname, method === 'HEAD', req, res);
      return;
    }

    this.sendJson(res, 404, { ok: false, code: 'UNSUPPORTED', message: 'Not found' });
  }

  private async handleApiRoute(
    method: string,
    pathname: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (method === 'GET' && pathname === '/api/rooms') {
      this.sendJson(res, 200, {
        ok: true,
        engineInstanceId: this.engine.engineInstanceId,
        sequence: this.sequence,
        rooms: this.engine.listRooms(),
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/rooms') {
      const body = await this.parseJsonObjectOrSendError(req, res);
      if (!body) return;
      const validation = validateCreateRoomRequest(body);
      if (!validation.ok) {
        this.sendJson(res, 400, {
          ok: false,
          code: 'INVALID_SCHEMA',
          message: `Invalid create room request: ${validation.errors.join('; ')}`,
        });
        return;
      }
      const outcome = await this.engine.createRoom(validation.value);
      const statusCode = outcome.ok
        ? 201
        : outcome.code === 'UNAUTHORIZED'
          ? 403
          : outcome.code === 'INVALID_SCHEMA'
            ? 400
            : 409;
      this.sendJson(res, statusCode, {
        ok: outcome.ok,
        code: outcome.code,
        message: this.sanitizeMessage(outcome.message),
        room: outcome.room ?? null,
      });
      return;
    }

    if (pathname === '/api/floors') {
      if (method === 'GET') {
        this.sendJson(res, 200, {
          ok: true,
          floors: this.engine.listFloors(),
        });
        return;
      }
      if (method === 'PUT' || method === 'POST') {
        const body = await this.parseJsonObjectOrSendError(req, res);
        if (!body) return;
        const cwd = typeof body.cwd === 'string' ? body.cwd.trim() : '';
        const label = typeof body.label === 'string' ? body.label.trim() : '';
        const explicitKey =
          typeof body.floorKey === 'string' ? body.floorKey.trim() : undefined;
        if (
          !cwd ||
          !label ||
          cwd.length > 1024 ||
          label.length > 80 ||
          /[\x00-\x1f]/.test(cwd) ||
          /[\x00-\x1f]/.test(label) ||
          (explicitKey !== undefined &&
            (explicitKey.length === 0 ||
              explicitKey.length > 256 ||
              /[\x00-\x1f]/.test(explicitKey)))
        ) {
          this.sendJson(res, 400, {
            ok: false,
            code: 'INVALID_SCHEMA',
            message: 'cwd (1..1024 chars), label (1..80 chars), and optional floorKey (1..256 chars) required',
          });
          return;
        }
        const outcome = this.engine.upsertFloor(cwd, label, explicitKey);
        if (!outcome.ok) {
          this.sendJson(
            res,
            outcome.code === 'UNAUTHORIZED' ? 403 : 400,
            {
              ok: false,
              code: outcome.code,
              message: this.sanitizeMessage(outcome.message),
            },
          );
          return;
        }
        this.sendJson(res, 200, {
          ok: true,
          floorKey: outcome.floorKey,
          floors: outcome.floors,
        });
        return;
      }
      if (method === 'DELETE') {
        const key = url.searchParams.get('key')?.trim() ?? '';
        if (!key) {
          this.sendJson(res, 400, {
            ok: false,
            code: 'INVALID_SCHEMA',
            message: 'key query parameter is required',
          });
          return;
        }
        const floors = this.engine.deleteFloor(key);
        this.sendJson(res, 200, { ok: true, floors });
        return;
      }
      this.sendJson(res, 405, { ok: false, code: 'UNSUPPORTED', message: 'Method not allowed' });
      return;
    }

    if (pathname === '/api/settings') {
      if (method === 'GET') {
        this.sendJson(res, 200, {
          ok: true,
          autoResumeOnBoot: this.engine.getAutoResumeOnBoot(),
          lastRunningRoomIds: this.engine.getLastRunningRoomIds(),
        });
        return;
      }
      if (method === 'PATCH' || method === 'PUT') {
        const body = await this.parseJsonObjectOrSendError(req, res);
        if (!body) return;
        const allowedKeys = new Set(['autoResumeOnBoot']);
        const unknownKeys = Object.keys(body).filter((k) => !allowedKeys.has(k));
        if (
          unknownKeys.length > 0 ||
          (body.autoResumeOnBoot !== undefined &&
            typeof body.autoResumeOnBoot !== 'boolean')
        ) {
          this.sendJson(res, 400, {
            ok: false,
            code: 'INVALID_SCHEMA',
            message: 'Invalid settings payload: expected optional boolean autoResumeOnBoot',
          });
          return;
        }
        if (typeof body.autoResumeOnBoot === 'boolean') {
          this.engine.setAutoResumeOnBoot(body.autoResumeOnBoot);
        }
        this.sendJson(res, 200, {
          ok: true,
          autoResumeOnBoot: this.engine.getAutoResumeOnBoot(),
          lastRunningRoomIds: this.engine.getLastRunningRoomIds(),
        });
        return;
      }
      this.sendJson(res, 405, { ok: false, code: 'UNSUPPORTED', message: 'Method not allowed' });
      return;
    }

    if (method === 'POST' && pathname === '/api/session/resume') {
      const result = await this.engine.resumePreviousSession();
      this.sendJson(res, 200, {
        ok: true,
        ...result,
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/workspaces') {
      this.sendJson(res, 200, {
        ok: true,
        workspaces: this.workspaceService.listWorkspaces(),
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/capabilities') {
      this.sendJson(res, 200, {
        ok: true,
        capabilities: this.workspaceService.getCapabilities(),
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/resources') {
      if (!this.scheduler) {
        this.sendJson(res, 501, {
          ok: false,
          code: 'UNSUPPORTED',
          message: 'Resource guard is not configured on this gateway',
        });
        return;
      }
      const decision = this.scheduler.getResourceGuard().evaluate();
      this.sendJson(res, 200, {
        ok: true,
        policy: this.scheduler.getResourceGuard().policy,
        decision,
      });
      return;
    }

    if (pathname === '/api/missions' || pathname.startsWith('/api/missions/')) {
      await this.handleMissionApiRoute(method, pathname, req, res);
      return;
    }

    const roomMatch = /^\/api\/rooms\/([^/]+)(?:\/(.*))?$/.exec(pathname);
    if (!roomMatch) {
      this.sendJson(res, 404, { ok: false, code: 'UNSUPPORTED', message: 'Unknown API route' });
      return;
    }

    let roomId: string;
    try {
      roomId = decodeURIComponent(roomMatch[1]!);
    } catch {
      this.sendJson(res, 400, {
        ok: false,
        code: 'INVALID_SCHEMA',
        message: 'Malformed room ID in URL',
      });
      return;
    }
    const subPath = roomMatch[2] ?? '';

    if (method === 'GET' && subPath === '') {
      const room = this.engine.getRoomState(roomId);
      if (!room) {
        this.sendJson(res, 404, {
          ok: false,
          code: 'UNKNOWN_ROOM',
          message: `Unknown room: ${roomId}`,
        });
        return;
      }
      this.sendJson(res, 200, { ok: true, room });
      return;
    }

    if (method === 'PATCH' && subPath === '') {
      const body = await this.parseJsonObjectOrSendError(req, res);
      if (!body) return;
      const validation = validateUpdateRoomRequest(body);
      if (!validation.ok) {
        this.sendJson(res, 400, {
          ok: false,
          code: 'INVALID_SCHEMA',
          message: `Invalid update room request: ${validation.errors.join('; ')}`,
        });
        return;
      }
      const outcome = this.engine.updateRoom(roomId, validation.value);
      const statusCode = outcome.ok
        ? 200
        : outcome.code === 'UNKNOWN_ROOM'
          ? 404
          : outcome.code === 'UNAUTHORIZED'
            ? 403
            : outcome.code === 'INVALID_SCHEMA'
              ? 400
              : 409;
      this.sendJson(res, statusCode, {
        ok: outcome.ok,
        code: outcome.code,
        message: this.sanitizeMessage(outcome.message),
        room: outcome.room ?? null,
      });
      return;
    }

    if (method === 'DELETE' && subPath === '') {
      const outcome = await this.engine.deleteRoom(roomId);
      this.sendJson(res, outcome.ok ? 200 : outcome.code === 'UNKNOWN_ROOM' ? 404 : 409, {
        ok: outcome.ok,
        code: outcome.code,
        message: this.sanitizeMessage(outcome.message),
        roomId,
      });
      return;
    }

    if (method === 'GET' && subPath === 'events') {
      const room = this.engine.getRoomState(roomId);
      if (!room) {
        this.sendJson(res, 404, {
          ok: false,
          code: 'UNKNOWN_ROOM',
          message: `Unknown room: ${roomId}`,
        });
        return;
      }
      const limitParam = Number.parseInt(url.searchParams.get('limit') ?? '100', 10);
      const limit = Number.isFinite(limitParam)
        ? Math.min(Math.max(1, limitParam), 500)
        : 100;
      const events = this.engine.db.getTransitions(roomId, limit);
      this.sendJson(res, 200, { ok: true, roomId, events });
      return;
    }

    if (method === 'GET' && subPath === 'terminal/snapshot') {
      const room = this.engine.getRoomState(roomId);
      if (!room) {
        this.sendJson(res, 404, {
          ok: false,
          code: 'UNKNOWN_ROOM',
          message: `Unknown room: ${roomId}`,
        });
        return;
      }
      const snap = this.engine.getTerminalSnapshot(roomId);
      if (!snap) {
        this.sendJson(res, 409, {
          ok: false,
          code: 'NOT_RUNNING',
          message: `Room ${roomId} has no active or recorded run`,
        });
        return;
      }
      this.sendJson(res, 200, {
        ok: true,
        roomId,
        runId: snap.runId,
        throughSeq: snap.snapshot.throughSeq,
        data: snap.snapshot.data,
        format: 'ansi',
        truncated: snap.snapshot.truncated,
      });
      return;
    }

    if (method === 'POST') {
      let body: Record<string, unknown>;
      try {
        const parsed = await this.readJsonBody(req);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          this.sendJson(res, 400, {
            ok: false,
            code: 'INVALID_SCHEMA',
            message: 'Request body must be a JSON object',
          });
          return;
        }
        body = parsed as Record<string, unknown>;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'INVALID_JSON';
        this.sendJson(res, msg === 'PAYLOAD_TOO_LARGE' ? 413 : 400, {
          ok: false,
          code: 'INVALID_SCHEMA',
          message: msg === 'PAYLOAD_TOO_LARGE' ? 'Payload too large' : 'Invalid JSON body',
        });
        return;
      }

      if (subPath === 'start') {
        if (
          typeof body.profileId !== 'string' ||
          typeof body.expectedVersion !== 'number' ||
          !Number.isInteger(body.expectedVersion)
        ) {
          this.sendJson(res, 400, {
            ok: false,
            code: 'INVALID_SCHEMA',
            message: 'profileId (string) and expectedVersion (integer) required',
          });
          return;
        }
        const outcome = await this.engine.startRoom({
          roomId,
          profileId: body.profileId,
          expectedVersion: body.expectedVersion,
        });
        this.sendJson(res, outcome.ok ? 200 : 409, {
          ok: outcome.ok,
          code: outcome.code,
          message: this.sanitizeMessage(outcome.message),
          room: outcome.room,
        });
        return;
      }

      if (subPath === 'stop') {
        if (
          typeof body.runId !== 'string' ||
          typeof body.expectedVersion !== 'number' ||
          !Number.isInteger(body.expectedVersion)
        ) {
          this.sendJson(res, 400, {
            ok: false,
            code: 'INVALID_SCHEMA',
            message: 'runId (string) and expectedVersion (integer) required',
          });
          return;
        }
        const outcome = await this.engine.stopRoom({
          roomId,
          runId: body.runId,
          expectedVersion: body.expectedVersion,
        });
        this.sendJson(res, outcome.ok ? 200 : 409, {
          ok: outcome.ok,
          code: outcome.code,
          message: this.sanitizeMessage(outcome.message),
          room: outcome.room,
        });
        return;
      }

      if (subPath === 'restart') {
        if (
          typeof body.expectedVersion !== 'number' ||
          !Number.isInteger(body.expectedVersion)
        ) {
          this.sendJson(res, 400, {
            ok: false,
            code: 'INVALID_SCHEMA',
            message: 'expectedVersion (integer) required',
          });
          return;
        }
        const outcome = await this.engine.restartRoom({
          roomId,
          profileId: typeof body.profileId === 'string' ? body.profileId : undefined,
          expectedVersion: body.expectedVersion,
        });
        this.sendJson(res, outcome.ok ? 200 : 409, {
          ok: outcome.ok,
          code: outcome.code,
          message: this.sanitizeMessage(outcome.message),
          room: outcome.room,
        });
        return;
      }

      if (subPath === 'input') {
        if (typeof body.runId !== 'string' || typeof body.data !== 'string') {
          this.sendJson(res, 400, {
            ok: false,
            code: 'INVALID_SCHEMA',
            message: 'runId (string) and data (string) required',
          });
          return;
        }
        const outcome = this.engine.sendInput({
          roomId,
          runId: body.runId,
          data: body.data,
        });
        this.sendJson(res, outcome.ok ? 200 : 409, {
          ok: outcome.ok,
          code: outcome.code,
          message: this.sanitizeMessage(outcome.message),
        });
        return;
      }

      if (subPath === 'resize') {
        if (
          typeof body.runId !== 'string' ||
          typeof body.cols !== 'number' ||
          typeof body.rows !== 'number'
        ) {
          this.sendJson(res, 400, {
            ok: false,
            code: 'INVALID_SCHEMA',
            message: 'runId (string), cols (integer), rows (integer) required',
          });
          return;
        }
        const outcome = this.engine.resizeTerminal({
          roomId,
          runId: body.runId,
          cols: body.cols,
          rows: body.rows,
        });
        this.sendJson(res, outcome.ok ? 200 : 409, {
          ok: outcome.ok,
          code: outcome.code,
          message: this.sanitizeMessage(outcome.message),
        });
        return;
      }

      if (subPath === 'prompt/respond') {
        if (
          typeof body.runId !== 'string' ||
          typeof body.promptId !== 'string' ||
          typeof body.option !== 'string' ||
          typeof body.expectedVersion !== 'number'
        ) {
          this.sendJson(res, 400, {
            ok: false,
            code: 'INVALID_SCHEMA',
            message: 'runId, promptId, option, and expectedVersion required',
          });
          return;
        }
        const outcome = this.engine.respondPrompt({
          roomId,
          runId: body.runId,
          promptId: body.promptId,
          option: body.option,
          expectedVersion: body.expectedVersion,
        });
        this.sendJson(res, outcome.ok ? 200 : 409, {
          ok: outcome.ok,
          code: outcome.code,
          message: this.sanitizeMessage(outcome.message),
        });
        return;
      }
    }

    this.sendJson(res, 404, { ok: false, code: 'UNSUPPORTED', message: 'Unknown room endpoint' });
  }

  private async parseJsonObjectOrSendError(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<Record<string, unknown> | null> {
    try {
      const parsed = await this.readJsonBody(req);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        this.sendJson(res, 400, {
          ok: false,
          code: 'INVALID_SCHEMA',
          message: 'Request body must be a JSON object',
        });
        return null;
      }
      return parsed as Record<string, unknown>;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'INVALID_JSON';
      this.sendJson(res, msg === 'PAYLOAD_TOO_LARGE' ? 413 : 400, {
        ok: false,
        code: 'INVALID_SCHEMA',
        message: msg === 'PAYLOAD_TOO_LARGE' ? 'Payload too large' : 'Invalid JSON body',
      });
      return null;
    }
  }

  private handleRoomCreated(state: RoomState): void {
    this.lastRoomStates.set(state.roomId, structuredClone(state));
    if (this.clients.size === 0) return;
    const msg: ServerMessage = {
      protocolVersion: PROTOCOL_VERSION,
      eventId: this.nextEventId(),
      sequence: this.nextSequence(),
      engineInstanceId: this.engine.engineInstanceId,
      timestamp: new Date().toISOString(),
      type: 'room.created',
      roomId: state.roomId,
      runId: state.runId,
      payload: {
        room: state,
      },
    };
    const serialized = JSON.stringify(msg);
    for (const [ws] of this.clients) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(serialized);
      }
    }
  }

  private handleRoomRemoved(roomId: string): void {
    this.lastRoomStates.delete(roomId);
    for (const session of this.clients.values()) {
      session.subscribedRooms.delete(roomId);
    }
    if (this.clients.size === 0) return;
    const msg: ServerMessage = {
      protocolVersion: PROTOCOL_VERSION,
      eventId: this.nextEventId(),
      sequence: this.nextSequence(),
      engineInstanceId: this.engine.engineInstanceId,
      timestamp: new Date().toISOString(),
      type: 'room.removed',
      roomId,
      payload: {
        roomId,
      },
    };
    const serialized = JSON.stringify(msg);
    for (const [ws] of this.clients) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(serialized);
      }
    }
  }

  private async handleMissionApiRoute(
    method: string,
    pathname: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (!this.scheduler) {
      this.sendJson(res, 501, {
        ok: false,
        code: 'UNSUPPORTED',
        message: 'Mission scheduler is not configured on this gateway',
      });
      return;
    }

    if (method === 'GET' && pathname === '/api/missions') {
      this.sendJson(res, 200, {
        ok: true,
        profiles: this.scheduler.listMissionProfiles(),
        missions: this.scheduler.listMissions(),
      });
      return;
    }

    if (method === 'POST' && pathname === '/api/missions/start') {
      let body: Record<string, unknown>;
      try {
        const parsed = await this.readJsonBody(req);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          this.sendJson(res, 400, {
            ok: false,
            code: 'INVALID_SCHEMA',
            message: 'Request body must be a JSON object',
          });
          return;
        }
        body = parsed as Record<string, unknown>;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'INVALID_JSON';
        this.sendJson(res, msg === 'PAYLOAD_TOO_LARGE' ? 413 : 400, {
          ok: false,
          code: 'INVALID_SCHEMA',
          message: msg === 'PAYLOAD_TOO_LARGE' ? 'Payload too large' : 'Invalid JSON body',
        });
        return;
      }

      if (typeof body.missionProfile !== 'string' || body.missionProfile.length === 0) {
        this.sendJson(res, 400, {
          ok: false,
          code: 'INVALID_SCHEMA',
          message: 'missionProfile (string) required',
        });
        return;
      }

      const outcome = await this.scheduler.startMissionProfile(body.missionProfile);
      this.sendJson(res, outcome.ok ? 200 : 409, {
        ok: outcome.ok,
        code: outcome.code,
        message: this.sanitizeMessage(outcome.message),
        mission: outcome.mission ?? null,
      });
      return;
    }

    const missionMatch = /^\/api\/missions\/([^/]+)(?:\/(.*))?$/.exec(pathname);
    if (!missionMatch) {
      this.sendJson(res, 404, { ok: false, code: 'UNSUPPORTED', message: 'Unknown mission endpoint' });
      return;
    }

    const missionId = decodeURIComponent(missionMatch[1]!);
    const subPath = missionMatch[2] ?? '';

    if (method === 'GET' && subPath === '') {
      const mission = this.scheduler.getMission(missionId);
      if (!mission) {
        this.sendJson(res, 404, {
          ok: false,
          code: 'INVALID_SCHEMA',
          message: `Unknown mission: ${missionId}`,
        });
        return;
      }
      this.sendJson(res, 200, { ok: true, mission });
      return;
    }

    if (method === 'POST' && subPath === 'cancel') {
      const outcome = await this.scheduler.cancelMission(missionId);
      this.sendJson(res, outcome.ok ? 200 : 404, {
        ok: outcome.ok,
        code: outcome.ok ? 'OK' : 'INVALID_SCHEMA',
        message: this.sanitizeMessage(outcome.message),
        mission: outcome.mission ?? null,
      });
      return;
    }

    this.sendJson(res, 404, { ok: false, code: 'UNSUPPORTED', message: 'Unknown mission endpoint' });
  }

  private handleMissionPatch(snapshot: MissionSnapshot): void {
    if (this.clients.size === 0) return;
    const msg: ServerMessage = {
      protocolVersion: PROTOCOL_VERSION,
      eventId: this.nextEventId(),
      sequence: this.nextSequence(),
      engineInstanceId: this.engine.engineInstanceId,
      timestamp: snapshot.updatedAt,
      type: 'mission.patch',
      payload: {
        missionId: snapshot.missionId,
        version: snapshot.version,
        state: snapshot.state,
        tasks: snapshot.tasks,
      },
    };
    const serialized = JSON.stringify(msg);
    for (const [ws] of this.clients) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(serialized);
      }
    }
  }

  private serveStaticAsset(
    pathname: string,
    headOnly: boolean,
    req: IncomingMessage,
    res: ServerResponse,
  ): void {
    if (!this.staticDir || !fs.existsSync(this.staticDir)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Dashboard build not present');
      return;
    }

    const cleanPath = pathname === '/' ? '/index.html' : pathname;
    const candidate = path.resolve(this.staticDir, `.${cleanPath}`);
    // Strict path traversal prevention
    if (!candidate.startsWith(this.staticDir + path.sep) && candidate !== this.staticDir) {
      this.sendJson(res, 403, {
        ok: false,
        code: 'UNAUTHORIZED',
        message: 'Path traversal denied',
      });
      return;
    }

    let filePath = candidate;
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      // SPA fallback only for non-asset routes
      if (!path.extname(cleanPath)) {
        filePath = path.join(this.staticDir, 'index.html');
      } else {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
    }

    if (!fs.existsSync(filePath)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
    const headers: Record<string, string> = {
      'Content-Type': contentType,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=300',
    };

    // Issue SameSite=Strict HttpOnly session cookie when serving the HTML entrypoint
    if (ext === '.html') {
      const hostHeader = (req.headers.host ?? '').toLowerCase();
      const fwdProto = String(req.headers['x-forwarded-proto'] ?? '').toLowerCase();
      const isHttps =
        fwdProto === 'https' || hostHeader.includes('.ts.net');
      headers['Set-Cookie'] =
        `${SESSION_COOKIE_NAME}=${encodeURIComponent(this.authToken)}; HttpOnly; SameSite=Strict; Path=/${isHttps ? '; Secure' : ''}`;
    }

    const data = fs.readFileSync(filePath);
    res.writeHead(200, headers);
    if (headOnly) {
      res.end();
    } else {
      res.end(data);
    }
  }

  private rejectUpgrade(socket: Duplex, statusCode: number, reason: string): void {
    const statusText = statusCode === 401 ? 'Unauthorized' : statusCode === 403 ? 'Forbidden' : 'Bad Request';
    socket.write(
      `HTTP/1.1 ${statusCode} ${statusText}\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n${reason}`,
    );
    socket.destroy();
  }

  private handleWsUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = new URL(req.url ?? '/', `http://${this.host}:${this.boundPort}`);
    if (url.pathname !== '/ws') {
      this.rejectUpgrade(socket, 404, 'Not Found');
      return;
    }

    if (!isAllowedHostHeader(req.headers.host, this.boundPort, this.allowedHosts)) {
      this.rejectUpgrade(socket, 403, 'BAD_ORIGIN: invalid Host');
      return;
    }

    if (!isAllowedOriginHeader(req.headers.origin, this.allowedOrigins)) {
      this.rejectUpgrade(socket, 403, 'BAD_ORIGIN: invalid Origin');
      return;
    }

    // Authenticate via Bearer header, Sec-WebSocket-Protocol (auth.<token>), or SameSite cookie
    const bearer = extractBearerToken(req.headers.authorization);
    const protoAuth = extractWsProtocolToken(req.headers['sec-websocket-protocol']);
    const cookies = parseCookies(req.headers.cookie);
    const cookieToken = cookies[SESSION_COOKIE_NAME] ?? null;

    const candidateToken = bearer ?? protoAuth.token ?? cookieToken;
    if (!candidateToken || !timingSafeTokenEqual(candidateToken, this.authToken)) {
      this.rejectUpgrade(socket, 401, 'UNAUTHORIZED');
      return;
    }

    this.wss!.handleUpgrade(req, socket, head, (ws) => {
      this.onWsConnection(ws, req);
    });
  }

  private onWsConnection(ws: WebSocket, req: IncomingMessage): void {
    const rawClientId = req.headers['x-client-id'];
    const clientId =
      typeof rawClientId === 'string' && rawClientId.length >= 1 && rawClientId.length <= 128
        ? rawClientId
        : `client-${crypto.randomUUID().slice(0, 8)}`;

    const session: ClientSession = {
      clientId,
      ws,
      subscribedRooms: new Map(),
      rateLimiter: new SlidingWindowRateLimiter(
        this.rateLimitMaxCommands,
        this.rateLimitWindowMs,
      ),
      requestCache: new Map(),
    };

    // Atomically register client and emit baseline snapshot at current sequence
    this.clients.set(ws, session);
    this.sendEngineSnapshot(session);

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        this.sendCommandResult(session, 'unknown', false, 'INVALID_SCHEMA', 'Binary frames are not supported');
        return;
      }
      const text = typeof data === 'string' ? data : data.toString('utf8');
      void this.handleClientMessage(session, text);
    });

    ws.on('close', () => {
      this.clients.delete(ws);
    });

    ws.on('error', () => {
      this.clients.delete(ws);
    });
  }

  private sendWsMessage(ws: WebSocket, message: ServerMessage): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify(message));
  }

  private sendEngineSnapshot(session: ClientSession): void {
    const baselineSequence = this.sequence;
    const rooms = this.engine.listRooms();
    const msg: ServerMessage = {
      protocolVersion: PROTOCOL_VERSION,
      eventId: this.nextEventId(),
      sequence: baselineSequence,
      engineInstanceId: this.engine.engineInstanceId,
      timestamp: new Date().toISOString(),
      type: 'engine.snapshot',
      payload: {
        rooms,
        baselineSequence,
      },
    };
    this.sendWsMessage(session.ws, msg);
  }

  private sendCommandResult(
    session: ClientSession,
    requestId: string,
    ok: boolean,
    code: CommandResultCode,
    message: string,
    roomId?: string,
    runId?: string | null,
  ): void {
    const safeRequestId =
      requestId && requestId.length >= 1 && requestId.length <= 128
        ? requestId
        : 'unknown';
    const msg: ServerMessage = {
      protocolVersion: PROTOCOL_VERSION,
      eventId: this.nextEventId(),
      sequence: this.nextSequence(),
      engineInstanceId: this.engine.engineInstanceId,
      timestamp: new Date().toISOString(),
      type: 'command.result',
      ...(roomId ? { roomId } : {}),
      ...(runId !== undefined ? { runId } : {}),
      payload: {
        requestId: safeRequestId,
        ok,
        code,
        message: this.sanitizeMessage(message),
      },
    };
    this.sendWsMessage(session.ws, msg);
  }

  private broadcastHeartbeat(): void {
    if (this.clients.size === 0) return;
    const nowIso = new Date().toISOString();
    const msg: ServerMessage = {
      protocolVersion: PROTOCOL_VERSION,
      eventId: this.nextEventId(),
      sequence: this.nextSequence(),
      engineInstanceId: this.engine.engineInstanceId,
      timestamp: nowIso,
      type: 'engine.heartbeat',
      payload: {
        serverTime: nowIso,
        uptimeMs: Date.now() - this.startedAtMs,
      },
    };
    const serialized = JSON.stringify(msg);
    for (const [ws] of this.clients) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(serialized);
      }
    }
  }

  private handleRoomTransition(
    record: StateTransitionRecord,
    nextState: RoomState,
  ): void {
    const prev = this.lastRoomStates.get(nextState.roomId);
    this.lastRoomStates.set(nextState.roomId, structuredClone(nextState));

    if (!prev) {
      const createdMsg: ServerMessage = {
        protocolVersion: PROTOCOL_VERSION,
        eventId: this.nextEventId(),
        sequence: this.nextSequence(),
        engineInstanceId: this.engine.engineInstanceId,
        timestamp: record.timestamp,
        type: 'room.created',
        roomId: nextState.roomId,
        runId: nextState.runId,
        payload: {
          room: nextState,
        },
      };
      const serialized = JSON.stringify(createdMsg);
      for (const [ws] of this.clients) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(serialized);
        }
      }
      return;
    }

    const changes = computeRoomPatchChanges(prev, nextState);
    const patchMsg: ServerMessage = {
      protocolVersion: PROTOCOL_VERSION,
      eventId: this.nextEventId(),
      sequence: this.nextSequence(),
      engineInstanceId: this.engine.engineInstanceId,
      timestamp: record.timestamp,
      type: 'room.patch',
      roomId: nextState.roomId,
      runId: nextState.runId,
      payload: {
        baseVersion: prev.version,
        version: nextState.version,
        changes,
      },
    };

    const serialized = JSON.stringify(patchMsg);
    for (const [ws] of this.clients) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(serialized);
      }
    }
  }

  private handleTerminalOutput(params: {
    roomId: string;
    runId: string;
    entry: TerminalChunkEntry;
  }): void {
    const { roomId, runId, entry } = params;
    const nowIso = new Date().toISOString();

    for (const session of this.clients.values()) {
      const sub = session.subscribedRooms.get(roomId);
      if (!sub) continue;
      if (sub.runId !== runId) continue;
      if (entry.outputSeq <= sub.lastSentSeq) continue;
      if (sub.gapNotified) continue;
      if (session.ws.readyState !== WebSocket.OPEN) continue;

      // Bounded slow-client backpressure protection:
      // Never pause other rooms or accumulate unbounded memory for a slow client.
      if (session.ws.bufferedAmount > this.maxClientBufferedBytes * 4) {
        session.subscribedRooms.delete(roomId);
        try {
          session.ws.close(1008, 'slow-client-backpressure');
        } catch {
          // ignore
        }
        continue;
      }

      if (session.ws.bufferedAmount > this.maxClientBufferedBytes) {
        sub.gapNotified = true;
        const gapMsg: ServerMessage = {
          protocolVersion: PROTOCOL_VERSION,
          eventId: this.nextEventId(),
          engineInstanceId: this.engine.engineInstanceId,
          timestamp: nowIso,
          type: 'terminal.gap',
          roomId,
          runId,
          payload: {
            roomId,
            runId,
            reason: 'slow-client-backpressure',
            fromSeq: entry.outputSeq,
          },
        };
        this.sendWsMessage(session.ws, gapMsg);
        continue;
      }

      sub.lastSentSeq = entry.outputSeq;
      const outMsg: ServerMessage = {
        protocolVersion: PROTOCOL_VERSION,
        eventId: this.nextEventId(),
        engineInstanceId: this.engine.engineInstanceId,
        timestamp: nowIso,
        type: 'terminal.output',
        roomId,
        runId,
        payload: {
          roomId,
          runId,
          outputSeq: entry.outputSeq,
          data: entry.data,
        },
      };
      this.sendWsMessage(session.ws, outMsg);
    }
  }

  private getCachedReceipt(session: ClientSession, requestId: string): DedupeEntry | null {
    const now = Date.now();
    const cached = session.requestCache.get(requestId);
    if (cached) {
      if (cached.expiresAt > now) {
        return cached;
      }
      session.requestCache.delete(requestId);
    }
    return null;
  }

  private saveReceipt(
    session: ClientSession,
    cmd: ClientCommand,
    outcome: { ok: boolean; code: CommandResultCode; message: string; roomId?: string; runId?: string | null },
  ): void {
    const safeMessage = this.sanitizeMessage(outcome.message);
    const entry: DedupeEntry = {
      ok: outcome.ok,
      code: outcome.code,
      message: safeMessage,
      roomId: outcome.roomId,
      runId: outcome.runId,
      expiresAt: Date.now() + this.requestDedupeTtlMs,
    };

    if (session.requestCache.size >= this.requestDedupeMaxEntries) {
      const oldestKey = session.requestCache.keys().next().value;
      if (oldestKey !== undefined) {
        session.requestCache.delete(oldestKey);
      }
    }
    session.requestCache.set(cmd.requestId, entry);

    // Persist receipt in bounded SQLite table
    try {
      this.engine.db.saveCommandReceipt({
        requestId: cmd.requestId,
        clientId: session.clientId,
        commandType: cmd.type,
        roomId: outcome.roomId ?? null,
        ok: outcome.ok,
        code: outcome.code,
        message: safeMessage,
        createdAt: new Date().toISOString(),
      });
    } catch {
      // Do not crash gateway on receipt audit write failure
    }
  }

  private async handleClientMessage(
    session: ClientSession,
    rawText: string,
  ): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      this.sendCommandResult(session, 'unknown', false, 'INVALID_SCHEMA', 'Malformed JSON frame');
      return;
    }

    const rawRequestId =
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof (parsed as Record<string, unknown>).requestId === 'string'
        ? ((parsed as Record<string, unknown>).requestId as string)
        : 'unknown';

    const validation = validateClientCommand(parsed);
    if (!validation.ok) {
      this.sendCommandResult(
        session,
        rawRequestId,
        false,
        'INVALID_SCHEMA',
        `Schema validation failed: ${validation.errors.join('; ')}`,
      );
      return;
    }

    const cmd = validation.value;

    // Rate limiting
    if (!session.rateLimiter.allow()) {
      this.sendCommandResult(
        session,
        cmd.requestId,
        false,
        'RATE_LIMITED',
        'Command rate limit exceeded',
      );
      return;
    }

    // Per-client requestId deduplication
    const existing = this.getCachedReceipt(session, cmd.requestId);
    if (existing) {
      this.sendCommandResult(
        session,
        cmd.requestId,
        existing.ok,
        existing.code,
        existing.message,
        existing.roomId,
        existing.runId,
      );
      return;
    }

    const outcome = await this.dispatchCommand(session, cmd);
    this.saveReceipt(session, cmd, outcome);
    this.sendCommandResult(
      session,
      cmd.requestId,
      outcome.ok,
      outcome.code,
      outcome.message,
      outcome.roomId,
      outcome.runId,
    );
  }

  private async dispatchCommand(
    session: ClientSession,
    cmd: ClientCommand,
  ): Promise<{
    ok: boolean;
    code: CommandResultCode;
    message: string;
    roomId?: string;
    runId?: string | null;
  }> {
    switch (cmd.type) {
      case 'room.start': {
        const res = await this.engine.startRoom({
          roomId: cmd.roomId,
          profileId: cmd.payload.profileId,
          expectedVersion: cmd.payload.expectedVersion,
        });
        return {
          ok: res.ok,
          code: res.code,
          message: res.message,
          roomId: cmd.roomId,
          runId: res.room?.runId ?? null,
        };
      }

      case 'room.stop': {
        const res = await this.engine.stopRoom({
          roomId: cmd.roomId,
          runId: cmd.runId,
          expectedVersion: cmd.payload.expectedVersion,
        });
        return {
          ok: res.ok,
          code: res.code,
          message: res.message,
          roomId: cmd.roomId,
          runId: res.room?.runId ?? cmd.runId,
        };
      }

      case 'room.restart': {
        const current = this.engine.getRoomState(cmd.roomId);
        if (!current) {
          return {
            ok: false,
            code: 'UNKNOWN_ROOM',
            message: `Unknown room: ${cmd.roomId}`,
            roomId: cmd.roomId,
          };
        }
        if (cmd.runId !== undefined && cmd.runId !== null && current.runId !== cmd.runId) {
          return {
            ok: false,
            code: 'STALE_RUN',
            message: `Run mismatch: expected ${current.runId ?? 'none'}, got ${cmd.runId}`,
            roomId: cmd.roomId,
            runId: current.runId,
          };
        }
        const res = await this.engine.restartRoom({
          roomId: cmd.roomId,
          profileId: cmd.payload.profileId,
          expectedVersion: cmd.payload.expectedVersion,
        });
        return {
          ok: res.ok,
          code: res.code,
          message: res.message,
          roomId: cmd.roomId,
          runId: res.room?.runId ?? null,
        };
      }

      case 'terminal.subscribe': {
        const room = this.engine.getRoomState(cmd.roomId);
        if (!room) {
          return {
            ok: false,
            code: 'UNKNOWN_ROOM',
            message: `Unknown room: ${cmd.roomId}`,
            roomId: cmd.roomId,
          };
        }
        if (!room.runId) {
          return {
            ok: false,
            code: 'NOT_RUNNING',
            message: `Room ${cmd.roomId} has no active run`,
            roomId: cmd.roomId,
            runId: null,
          };
        }
        if (cmd.runId !== undefined && cmd.runId !== null && cmd.runId !== room.runId) {
          return {
            ok: false,
            code: 'STALE_RUN',
            message: `Run mismatch: expected ${room.runId}, got ${cmd.runId}`,
            roomId: cmd.roomId,
            runId: room.runId,
          };
        }

        const runId = room.runId;
        const nowIso = new Date().toISOString();

        if (cmd.payload.lastOutputSeq !== undefined) {
          const replayResult = this.engine.replayTerminalAfter(
            cmd.roomId,
            cmd.payload.lastOutputSeq,
          );
          if (!replayResult) {
            return {
              ok: false,
              code: 'NOT_RUNNING',
              message: `Room ${cmd.roomId} has no terminal buffer`,
              roomId: cmd.roomId,
              runId,
            };
          }

          if (replayResult.replay.gap) {
            // Do not stream broken frames; notify client to request fresh snapshot
            session.subscribedRooms.set(cmd.roomId, {
              runId,
              lastSentSeq: replayResult.replay.latestSeq,
              gapNotified: true,
            });
            const gapMsg: ServerMessage = {
              protocolVersion: PROTOCOL_VERSION,
              eventId: this.nextEventId(),
              engineInstanceId: this.engine.engineInstanceId,
              timestamp: nowIso,
              type: 'terminal.gap',
              roomId: cmd.roomId,
              runId,
              payload: {
                roomId: cmd.roomId,
                runId,
                reason: 'buffer-evicted',
                fromSeq: replayResult.replay.earliestAvailableSeq,
              },
            };
            this.sendWsMessage(session.ws, gapMsg);
            return {
              ok: true,
              code: 'OK',
              message: 'Terminal gap detected; request snapshot without lastOutputSeq',
              roomId: cmd.roomId,
              runId,
            };
          }

          // Atomically register subscription before emitting replay chunks
          session.subscribedRooms.set(cmd.roomId, {
            runId,
            lastSentSeq: replayResult.replay.latestSeq,
            gapNotified: false,
          });
          for (const chunk of replayResult.replay.chunks) {
            const outMsg: ServerMessage = {
              protocolVersion: PROTOCOL_VERSION,
              eventId: this.nextEventId(),
              engineInstanceId: this.engine.engineInstanceId,
              timestamp: nowIso,
              type: 'terminal.output',
              roomId: cmd.roomId,
              runId,
              payload: {
                roomId: cmd.roomId,
                runId,
                outputSeq: chunk.outputSeq,
                data: chunk.data,
              },
            };
            this.sendWsMessage(session.ws, outMsg);
          }
          return {
            ok: true,
            code: 'OK',
            message: `Subscribed to room ${cmd.roomId} (replayed ${replayResult.replay.chunks.length} chunks)`,
            roomId: cmd.roomId,
            runId,
          };
        }

        // Fresh snapshot + atomic subscription at throughSeq
        const snap = this.engine.getTerminalSnapshot(cmd.roomId);
        if (!snap) {
          return {
            ok: false,
            code: 'NOT_RUNNING',
            message: `Room ${cmd.roomId} has no terminal buffer`,
            roomId: cmd.roomId,
            runId,
          };
        }

        session.subscribedRooms.set(cmd.roomId, {
          runId: snap.runId,
          lastSentSeq: snap.snapshot.throughSeq,
          gapNotified: false,
        });

        const snapMsg: ServerMessage = {
          protocolVersion: PROTOCOL_VERSION,
          eventId: this.nextEventId(),
          engineInstanceId: this.engine.engineInstanceId,
          timestamp: nowIso,
          type: 'terminal.snapshot',
          roomId: cmd.roomId,
          runId: snap.runId,
          payload: {
            roomId: cmd.roomId,
            runId: snap.runId,
            throughSeq: snap.snapshot.throughSeq,
            data: snap.snapshot.data,
            format: 'ansi',
            truncated: snap.snapshot.truncated,
          },
        };
        this.sendWsMessage(session.ws, snapMsg);

        return {
          ok: true,
          code: 'OK',
          message: `Subscribed to room ${cmd.roomId} snapshot throughSeq=${snap.snapshot.throughSeq}`,
          roomId: cmd.roomId,
          runId: snap.runId,
        };
      }

      case 'terminal.unsubscribe': {
        session.subscribedRooms.delete(cmd.roomId);
        return {
          ok: true,
          code: 'OK',
          message: `Unsubscribed from room ${cmd.roomId}`,
          roomId: cmd.roomId,
        };
      }

      case 'terminal.input': {
        const res = this.engine.sendInput({
          roomId: cmd.roomId,
          runId: cmd.runId,
          data: cmd.payload.data,
        });
        return {
          ok: res.ok,
          code: res.code,
          message: res.message,
          roomId: cmd.roomId,
          runId: cmd.runId,
        };
      }

      case 'terminal.resize': {
        const res = this.engine.resizeTerminal({
          roomId: cmd.roomId,
          runId: cmd.runId,
          cols: cmd.payload.cols,
          rows: cmd.payload.rows,
        });
        return {
          ok: res.ok,
          code: res.code,
          message: res.message,
          roomId: cmd.roomId,
          runId: cmd.runId,
        };
      }

      case 'prompt.respond': {
        const res = this.engine.respondPrompt({
          roomId: cmd.roomId,
          runId: cmd.runId,
          promptId: cmd.payload.promptId,
          option: cmd.payload.option,
          expectedVersion: cmd.payload.expectedVersion,
        });
        return {
          ok: res.ok,
          code: res.code,
          message: res.message,
          roomId: cmd.roomId,
          runId: cmd.runId,
        };
      }

      case 'engine.resync': {
        this.sendEngineSnapshot(session);
        return {
          ok: true,
          code: 'OK',
          message: `Resynced snapshot at sequence ${this.sequence}`,
        };
      }

      case 'mission.start': {
        if (!this.scheduler) {
          return {
            ok: false,
            code: 'UNSUPPORTED',
            message: 'Mission scheduler is not configured',
          };
        }
        const res = await this.scheduler.startMissionProfile(cmd.payload.missionProfile);
        return {
          ok: res.ok,
          code: res.code,
          message: res.message,
        };
      }

      case 'mission.status': {
        if (!this.scheduler) {
          return {
            ok: false,
            code: 'UNSUPPORTED',
            message: 'Mission scheduler is not configured',
          };
        }
        if (cmd.payload.missionId) {
          const mission = this.scheduler.getMission(cmd.payload.missionId);
          if (!mission) {
            return {
              ok: false,
              code: 'INVALID_SCHEMA',
              message: `Unknown mission: ${cmd.payload.missionId}`,
            };
          }
          const msg: ServerMessage = {
            protocolVersion: PROTOCOL_VERSION,
            eventId: this.nextEventId(),
            sequence: this.nextSequence(),
            engineInstanceId: this.engine.engineInstanceId,
            timestamp: mission.updatedAt,
            type: 'mission.patch',
            payload: {
              missionId: mission.missionId,
              version: mission.version,
              state: mission.state,
              tasks: mission.tasks,
            },
          };
          this.sendWsMessage(session.ws, msg);
          return {
            ok: true,
            code: 'OK',
            message: `Mission ${mission.missionId} state=${mission.state}`,
          };
        }
        const missions = this.scheduler.listMissions();
        for (const m of missions) {
          const msg: ServerMessage = {
            protocolVersion: PROTOCOL_VERSION,
            eventId: this.nextEventId(),
            sequence: this.nextSequence(),
            engineInstanceId: this.engine.engineInstanceId,
            timestamp: m.updatedAt,
            type: 'mission.patch',
            payload: {
              missionId: m.missionId,
              version: m.version,
              state: m.state,
              tasks: m.tasks,
            },
          };
          this.sendWsMessage(session.ws, msg);
        }
        return {
          ok: true,
          code: 'OK',
          message: `Reported ${missions.length} mission(s)`,
        };
      }
    }
  }
}
