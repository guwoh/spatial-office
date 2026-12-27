#!/usr/bin/env node
/**
 * Cross-platform status probe for Spatial Office (`npm run status`).
 * Reads <runtimeDir>/server.pid.json, verifies PID liveness, and probes /api/health.
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '../..');

function readProcStartTime(pid) {
  if (process.platform !== 'linux') return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rparen = stat.lastIndexOf(')');
    if (rparen === -1) return null;
    const fields = stat.slice(rparen + 2).trim().split(/\s+/);
    return fields[19] ?? null;
  } catch {
    return null;
  }
}

function isOwnedPidAlive(record) {
  if (!record || !Number.isInteger(record.pid) || record.pid <= 0) return false;
  try {
    process.kill(record.pid, 0);
  } catch {
    return false;
  }
  if (record.procStartTime && process.platform === 'linux') {
    const current = readProcStartTime(record.pid);
    if (!current || current !== record.procStartTime) {
      return false;
    }
  }
  return true;
}

async function main() {
  const argv = process.argv.slice(2);
  const asJson = argv.includes('--json');
  let runtimeDir = path.resolve(
    process.env.SO_RUNTIME_DIR ||
      process.env.SAS_RUNTIME_DIR ||
      path.join(PROJECT_ROOT, 'runtime'),
  );
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--runtime-dir' && argv[i + 1]) {
      runtimeDir = path.resolve(argv[++i]);
    }
  }

  const pidFile = path.join(runtimeDir, 'server.pid.json');
  if (!fs.existsSync(pidFile)) {
    const out = { running: false, status: 'STOPPED', reason: 'no-pid-file', pidFile };
    if (asJson) {
      process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    } else {
      process.stdout.write('Spatial Office status: STOPPED (no PID file)\n');
    }
    process.exit(3);
  }

  let record;
  try {
    record = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
  } catch {
    const out = { running: false, status: 'STOPPED', reason: 'invalid-pid-file', pidFile };
    if (asJson) {
      process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    } else {
      process.stdout.write('Spatial Office status: STOPPED (corrupt PID file)\n');
    }
    process.exit(3);
  }

  if (!isOwnedPidAlive(record)) {
    const out = {
      running: false,
      status: 'STALE',
      reason: 'process-not-alive-or-pid-reused',
      pid: record.pid,
      pidFile,
    };
    if (asJson) {
      process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    } else {
      process.stdout.write(
        `Spatial Office status: STOPPED (stale PID ${record.pid}; process exited)\n`,
      );
    }
    process.exit(3);
  }

  let health = null;
  let healthOk = false;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    const res = await fetch(`${record.baseUrl}/api/health`, {
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (res.ok) {
      health = await res.json();
      healthOk = health?.ok === true;
    }
  } catch {
    healthOk = false;
  }

  const out = {
    running: true,
    healthy: healthOk,
    status: healthOk ? 'RUNNING' : 'DEGRADED',
    pid: record.pid,
    baseUrl: record.baseUrl,
    engineInstanceId: record.engineInstanceId,
    startedAt: record.startedAt,
    health,
  };
  if (asJson) {
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  } else {
    process.stdout.write(
      `Spatial Office status: ${out.status} | URL: ${out.baseUrl} | PID: ${out.pid} | Rooms: ${health?.roomsCount ?? '?'} | Active: ${health?.activeSessions ?? '?'}\n`,
    );
  }
  process.exit(healthOk ? 0 : 1);
}

main().catch((err) => {
  process.stderr.write(
    `[status] Error: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
