import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { buildSanitizedEnv } from './normalizer.js';

export type RealCliId = 'gemini' | 'claude' | 'codex';

export interface CliBinaryDiscovery {
  id: RealCliId;
  binaryName: string;
  found: boolean;
  executablePath: string | null;
  version: string | null;
  rawVersionOutput: string | null;
  helpAvailable: boolean;
  detectedFlags: string[];
  error: string | null;
}

export interface ForbiddenFlagRule {
  /** Exact flag token (e.g. '--yolo', '-y') */
  flag: string;
  /** Optional disallowed values when passed as `--flag=val` or `--flag val` */
  disallowedValues?: readonly string[];
  /** Human-readable reason for rejection */
  reason: string;
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bsk-[0-9A-Za-z_-]{16,}\b/g,
  /\bBearer\s+[0-9A-Za-z._-]{16,}\b/gi,
];

/**
 * Redact accidental secret-looking tokens from diagnostic strings.
 */
export function redactCliText(input: string): string {
  let out = input;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, '[REDACTED]');
  }
  return out;
}

/**
 * Resolve an executable in a sanitized PATH without invoking a shell
 * and without inspecting any credential/token stores.
 * Supports POSIX executable bits and Windows PATHEXT (.exe, .cmd, .bat, .ps1).
 */
export function resolveExecutableInPath(
  binaryName: string,
  envPath: string | undefined = process.env.PATH,
  platform: NodeJS.Platform = process.platform,
  pathExtEnv: string | undefined = process.env.PATHEXT,
): string | null {
  if (!binaryName || binaryName.includes('/') || binaryName.includes('\\')) {
    return null;
  }
  const delimiter = platform === 'win32' ? ';' : ':';
  const pathDirs = (envPath ?? '')
    .split(delimiter)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

  if (platform === 'win32') {
    const rawExts = (pathExtEnv ?? '.COM;.EXE;.BAT;.CMD;.PS1')
      .split(';')
      .map((e) => e.trim())
      .filter(Boolean);
    const hasExt = /\.[a-z0-9]+$/i.test(binaryName);
    const candidateNames = hasExt
      ? [binaryName]
      : [binaryName, ...rawExts.map((ext) => `${binaryName}${ext.toLowerCase()}`), ...rawExts.map((ext) => `${binaryName}${ext.toUpperCase()}`)];
    const uniqueNames = Array.from(new Set(candidateNames));

    for (const dir of pathDirs) {
      for (const name of uniqueNames) {
        const candidate = path.join(dir, name);
        try {
          const stat = fs.statSync(candidate);
          if (stat.isFile()) return candidate;
        } catch {
          // Not present
        }
      }
    }
    return null;
  }

  for (const dir of pathDirs) {
    const candidate = path.join(dir, binaryName);
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Not present or not executable
    }
  }
  return null;
}

function spawnCliProbe(
  executablePath: string,
  args: string[],
  timeoutMs: number,
  env: Record<string, string>,
) {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(executablePath)) {
    const comspec = process.env.ComSpec || 'cmd.exe';
    return spawnSync(comspec, ['/d', '/s', '/c', executablePath, ...args], {
      encoding: 'utf8',
      timeout: timeoutMs,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }
  return spawnSync(executablePath, args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/**
 * Discover an installed CLI binary, its `--version`, and verified `--help` flags.
 * Runs only `--version` and `--help` with a sanitized env and no shell interpolation.
 */
export function discoverCliBinary(
  id: RealCliId,
  binaryName: string = id,
  options: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): CliBinaryDiscovery {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const sourceEnv = options.env ?? process.env;
  const executablePath = resolveExecutableInPath(binaryName, sourceEnv.PATH);

  if (!executablePath) {
    return {
      id,
      binaryName,
      found: false,
      executablePath: null,
      version: null,
      rawVersionOutput: null,
      helpAvailable: false,
      detectedFlags: [],
      error: `${binaryName} not found in PATH`,
    };
  }

  const env = buildSanitizedEnv(sourceEnv, [
    'PATH',
    'HOME',
    'USER',
    'LANG',
    'LC_ALL',
    'TERM',
    'NO_COLOR',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'SystemRoot',
    'ComSpec',
    'PATHEXT',
    'TEMP',
    'TMP',
  ]);

  const versionRes = spawnCliProbe(executablePath, ['--version'], timeoutMs, env);

  const rawVersion = redactCliText(
    `${versionRes.stdout ?? ''}\n${versionRes.stderr ?? ''}`.trim(),
  );
  const firstVersionLine =
    rawVersion
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? null;

  const helpRes = spawnCliProbe(executablePath, ['--help'], timeoutMs, env);

  const helpText = `${helpRes.stdout ?? ''}\n${helpRes.stderr ?? ''}`;
  const helpAvailable = helpRes.status === 0 && helpText.trim().length > 0;

  const flagSet = new Set<string>();
  const flagRe = /(?:^|[\s,])(--[a-z][a-z0-9-]*)/gm;
  let m: RegExpExecArray | null;
  while ((m = flagRe.exec(helpText)) !== null) {
    if (m[1]) {
      flagSet.add(m[1]);
    }
  }

  const error =
    versionRes.error?.message ??
    (versionRes.status !== 0 ? `version exited with ${versionRes.status}` : null);

  return {
    id,
    binaryName,
    found: true,
    executablePath,
    version: firstVersionLine,
    rawVersionOutput: rawVersion || null,
    helpAvailable,
    detectedFlags: Array.from(flagSet).sort(),
    error,
  };
}

/**
 * Enforce zero-bypass policy on CLI launch arguments.
 * Rejects forbidden permission-bypass / sandbox-disable flags before spawning.
 */
export function assertSafeCliArgs(
  adapterId: string,
  args: readonly string[],
  rules: readonly ForbiddenFlagRule[],
): void {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i] ?? '';
    for (const rule of rules) {
      if (!rule.disallowedValues) {
        if (token === rule.flag || token.startsWith(`${rule.flag}=`)) {
          throw new Error(
            `[${adapterId}] Forbidden unsafe CLI flag "${token}": ${rule.reason}`,
          );
        }
      } else {
        if (token.startsWith(`${rule.flag}=`)) {
          const val = token.slice(rule.flag.length + 1).trim();
          if (rule.disallowedValues.includes(val)) {
            throw new Error(
              `[${adapterId}] Forbidden unsafe CLI flag "${token}": ${rule.reason}`,
            );
          }
        } else if (token === rule.flag) {
          const next = (args[i + 1] ?? '').trim();
          if (rule.disallowedValues.includes(next)) {
            throw new Error(
              `[${adapterId}] Forbidden unsafe CLI flag "${token} ${next}": ${rule.reason}`,
            );
          }
        }
      }
    }
  }
}
