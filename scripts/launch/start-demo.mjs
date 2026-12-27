#!/usr/bin/env node
/**
 * Cross-platform local launcher for Spatial Office (Windows & Linux/macOS).
 * - Loopback-only (127.0.0.1), default port 47831 (override via SO_PORT / SAS_PORT or --port).
 * - Never kills unrelated processes on port conflict; fails clearly with port override hint.
 * - Writes PID metadata to <runtimeDir>/server.pid.json (never stores or prints raw auth tokens).
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

function atomicWriteJson(targetPath, data) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, targetPath);
}

function parseCliArgs(argv) {
  const portEnv = process.env.SO_PORT ?? process.env.SAS_PORT;
  const opts = {
    autoStartDemo: !argv.includes('--no-demo'),
    port: portEnv ? Number.parseInt(portEnv, 10) : 47831,
    host: process.env.SO_HOST || process.env.SAS_HOST || '127.0.0.1',
    runtimeDir: path.resolve(
      process.env.SO_RUNTIME_DIR ||
        process.env.SAS_RUNTIME_DIR ||
        path.join(PROJECT_ROOT, 'runtime'),
    ),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port' && argv[i + 1]) {
      opts.port = Number.parseInt(argv[++i], 10);
    } else if (arg === '--host' && argv[i + 1]) {
      opts.host = argv[++i];
    } else if (arg === '--runtime-dir' && argv[i + 1]) {
      opts.runtimeDir = path.resolve(argv[++i]);
    }
  }
  return opts;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const engineEntry = path.join(PROJECT_ROOT, 'apps/engine/dist/main.js');
  const dashboardIndex = path.join(PROJECT_ROOT, 'apps/dashboard/dist/index.html');

  if (!fs.existsSync(engineEntry) || !fs.existsSync(dashboardIndex)) {
    process.stderr.write(
      '[spatial-office] Build artifacts missing. Run `npm run build` first.\n',
    );
    process.exit(1);
  }

  if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) {
    process.stderr.write(
      `[spatial-office] Invalid port: ${String(opts.port)}. Expected 0..65535.\n`,
    );
    process.exit(1);
  }

  const pidFile = path.join(opts.runtimeDir, 'server.pid.json');
  if (fs.existsSync(pidFile)) {
    try {
      const existing = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
      if (isOwnedPidAlive(existing)) {
        process.stderr.write(
          `[spatial-office] Already running (pid=${existing.pid}, url=${existing.baseUrl}). ` +
            `Run \`npm run stop\` first or use a different SO_PORT.\n`,
        );
        process.exit(2);
      }
      fs.unlinkSync(pidFile);
    } catch {
      // Ignore corrupt stale PID file
    }
  }

  // Use pathToFileURL so dynamic import works reliably on both Windows (file:///C:/...) and POSIX
  const { startLocalServer } = await import(pathToFileURL(engineEntry).href);
  let server;
  try {
    server = await startLocalServer({
      host: opts.host,
      port: opts.port,
      runtimeDir: opts.runtimeDir,
      autoStartDemo: opts.autoStartDemo,
      autoResumePrevious: !opts.autoStartDemo,
    });
  } catch (err) {
    if (err && err.code === 'EADDRINUSE') {
      process.stderr.write(
        `[spatial-office] Port ${opts.host}:${opts.port} is already in use by another process.\n` +
          `Refusing to kill unrelated processes. Override the port with:\n` +
          `  node scripts/launch/start-demo.mjs --port 47832\n`,
      );
      process.exit(2);
    }
    throw err;
  }

  const pidRecord = {
    schemaVersion: 1,
    pid: process.pid,
    platform: process.platform,
    procStartTime: readProcStartTime(process.pid),
    host: server.address.host,
    port: server.address.port,
    baseUrl: server.address.baseUrl,
    engineInstanceId: server.engine.engineInstanceId,
    demoMode: opts.autoStartDemo,
    startedAt: new Date().toISOString(),
  };
  atomicWriteJson(pidFile, pidRecord);

  process.stdout.write(
    `Spatial Office ready (loopback-only, OS: ${process.platform})\n` +
      `Open in browser: ${server.address.baseUrl}\n` +
      `PID: ${process.pid} | Engine: ${server.engine.engineInstanceId} | Demo rooms: ${opts.autoStartDemo ? '3 fixture rooms active' : 'Auto-Resume mode'}\n` +
      `Stop cleanly with Ctrl+C or \`npm run stop\`.\n`,
  );

  let exiting = false;
  const handleSignal = async (sig) => {
    if (exiting) return;
    exiting = true;
    process.stdout.write(`[spatial-office] Received ${sig}, shutting down cleanly...\n`);
    try {
      await server.shutdown();
    } finally {
      try {
        if (fs.existsSync(pidFile)) {
          const current = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
          if (current.pid === process.pid) {
            fs.unlinkSync(pidFile);
          }
        }
      } catch {
        // ignore
      }
      process.exit(0);
    }
  };

  process.on('SIGINT', () => void handleSignal('SIGINT'));
  process.on('SIGTERM', () => void handleSignal('SIGTERM'));
}

main().catch((err) => {
  process.stderr.write(
    `[spatial-office] Startup failed: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
