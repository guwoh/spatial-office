#!/usr/bin/env node
/**
 * Cross-platform safe stop script for Spatial Office (`npm run stop`).
 * Verifies owned PID before stopping (uses SIGTERM/SIGKILL on POSIX, taskkill /T /F on Windows).
 */
import { spawnSync } from 'node:child_process';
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

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const argv = process.argv.slice(2);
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
    process.stdout.write('[stop] Spatial Office is not running (no PID file).\n');
    process.exit(0);
  }

  let record;
  try {
    record = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
  } catch {
    fs.unlinkSync(pidFile);
    process.stdout.write('[stop] Removed corrupt PID file.\n');
    process.exit(0);
  }

  if (!isOwnedPidAlive(record)) {
    fs.unlinkSync(pidFile);
    process.stdout.write(
      `[stop] Stale PID ${record.pid} is no longer running; removed PID file without signalling.\n`,
    );
    process.exit(0);
  }

  process.stdout.write(
    `[stop] Stopping Spatial Office PID ${record.pid} (${record.baseUrl})...\n`,
  );

  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(record.pid), '/T', '/F'], {
      stdio: 'ignore',
      timeout: 5000,
      windowsHide: true,
    });
  } else {
    try {
      process.kill(record.pid, 'SIGTERM');
    } catch {
      // Already exited
    }

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && isOwnedPidAlive(record)) {
      await delay(50);
    }

    if (isOwnedPidAlive(record)) {
      process.stderr.write(
        `[stop] PID ${record.pid} did not exit after 5s; escalating to SIGKILL.\n`,
      );
      try {
        process.kill(record.pid, 'SIGKILL');
      } catch {
        // ignore
      }
      const killDeadline = Date.now() + 1500;
      while (Date.now() < killDeadline && isOwnedPidAlive(record)) {
        await delay(50);
      }
    }
  }

  if (fs.existsSync(pidFile)) {
    try {
      fs.unlinkSync(pidFile);
    } catch {
      // ignore
    }
  }

  process.stdout.write(`[stop] Spatial Office PID ${record.pid} stopped cleanly.\n`);
}

main().catch((err) => {
  process.stderr.write(
    `[stop] Error: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
