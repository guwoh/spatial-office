import crypto from 'node:crypto';

export const WS_PROTOCOL_V1 = 'spatial-office.v1';
export const WS_AUTH_PREFIX = 'auth.';
export const SESSION_COOKIE_NAME = 'sas_session';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

/**
 * Strictly enforce loopback-only binding per docs/ARCHITECTURE.md & docs/ACCEPTANCE.md (A12).
 * Rejects 0.0.0.0, ::, and any non-loopback address.
 */
export function assertLoopbackHost(host: string): string {
  const normalized = host.trim().toLowerCase();
  if (!LOOPBACK_HOSTS.has(normalized)) {
    throw new Error(
      `Refusing to bind non-loopback host "${host}". Only loopback (127.0.0.1, ::1, localhost) is permitted.`,
    );
  }
  return normalized === 'localhost' ? '127.0.0.1' : normalized;
}

export function generateSessionToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

export function timingSafeTokenEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

const TAILSCALE_HOST_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+\.ts\.net$/;

function parseValidatedExtraOrigin(raw: string): {
  origin: string;
  host: string;
  isTailscale: boolean;
} | null {
  const trimmed = raw.trim().toLowerCase().replace(/\/+$/, '');
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.username || parsed.password) {
    return null;
  }
  if (parsed.protocol === 'https:' && TAILSCALE_HOST_RE.test(parsed.hostname)) {
    return { origin: parsed.origin, host: parsed.host, isTailscale: true };
  }
  if (
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' ||
      parsed.hostname === 'localhost' ||
      parsed.hostname === '[::1]') &&
    parsed.port !== ''
  ) {
    return { origin: parsed.origin, host: parsed.host, isTailscale: false };
  }
  return null;
}

export function buildAllowedHosts(
  boundPort: number,
  extraAllowedOrigins: string[] = [],
): Set<string> {
  const allowed = new Set<string>([
    `127.0.0.1:${boundPort}`,
    `localhost:${boundPort}`,
    `[::1]:${boundPort}`,
  ]);
  for (const origin of extraAllowedOrigins) {
    const parsed = parseValidatedExtraOrigin(origin);
    if (parsed?.isTailscale) {
      allowed.add(parsed.host);
    }
  }
  return allowed;
}

export function isAllowedHostHeader(
  hostHeader: string | undefined,
  boundPort: number,
  allowedHosts?: Set<string>,
): boolean {
  if (!hostHeader) return false;
  const h = hostHeader.trim().toLowerCase();
  if (allowedHosts) {
    return allowedHosts.has(h);
  }
  return (
    h === `127.0.0.1:${boundPort}` ||
    h === `localhost:${boundPort}` ||
    h === `[::1]:${boundPort}`
  );
}

export function buildAllowedOrigins(
  boundPort: number,
  extraAllowedOrigins: string[] = [],
): Set<string> {
  const allowed = new Set<string>([
    `http://127.0.0.1:${boundPort}`,
    `http://localhost:${boundPort}`,
    `http://[::1]:${boundPort}`,
  ]);
  for (const origin of extraAllowedOrigins) {
    const parsed = parseValidatedExtraOrigin(origin);
    if (parsed) {
      allowed.add(parsed.origin);
    }
  }
  return allowed;
}

export function isAllowedOriginHeader(
  originHeader: string | undefined,
  allowedOrigins: Set<string>,
): boolean {
  if (originHeader === undefined) {
    // Programmatic non-browser clients (e.g. Node ws / CLI) may omit Origin;
    // they must still present a valid auth token.
    return true;
  }
  const normalized = originHeader.trim().toLowerCase().replace(/\/+$/, '');
  return allowedOrigins.has(normalized);
}

export function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const match = /^Bearer\s+([^\s]+)$/i.exec(authHeader.trim());
  return match?.[1] ?? null;
}

export function extractWsProtocolToken(protocolHeader: string | undefined): {
  hasV1Protocol: boolean;
  token: string | null;
} {
  if (!protocolHeader) {
    return { hasV1Protocol: false, token: null };
  }
  const parts = protocolHeader
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  let hasV1Protocol = false;
  let token: string | null = null;
  for (const part of parts) {
    if (part === WS_PROTOCOL_V1) {
      hasV1Protocol = true;
    } else if (part.startsWith(WS_AUTH_PREFIX) && part.length > WS_AUTH_PREFIX.length) {
      token = part.slice(WS_AUTH_PREFIX.length);
    }
  }
  return { hasV1Protocol, token };
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const pair of cookieHeader.split(';')) {
    const idx = pair.indexOf('=');
    if (idx <= 0) continue;
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

export function redactSecrets(text: string, secrets: string[]): string {
  let result = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 8) {
      result = result.split(secret).join('[REDACTED]');
    }
  }
  return result;
}

/**
 * Bounded per-client sliding window rate limiter.
 */
export class SlidingWindowRateLimiter {
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly timestamps: number[] = [];

  constructor(maxRequests: number, windowMs: number) {
    this.maxRequests = Math.max(1, maxRequests);
    this.windowMs = Math.max(100, windowMs);
  }

  allow(nowMs: number = Date.now()): boolean {
    const cutoff = nowMs - this.windowMs;
    while (this.timestamps.length > 0 && this.timestamps[0]! <= cutoff) {
      this.timestamps.shift();
    }
    if (this.timestamps.length >= this.maxRequests) {
      return false;
    }
    this.timestamps.push(nowMs);
    return true;
  }
}
