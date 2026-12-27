import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { startLocalServer } from '../../apps/engine/src/main.js';
import { WS_PROTOCOL_V1 } from '../../apps/engine/src/gateway/security.js';
import { PROTOCOL_VERSION, type ServerMessage } from '@spatial-office/protocol';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '../..');

describe('P5 Integration: Zero-token DAG via Gateway + Local Ops Scripts', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('runs demo-dag via WebSocket/HTTP gateway, emits mission.patch, and exposes /api/resources', async () => {
    const runtimeBase = path.join(PROJECT_ROOT, 'runtime');
    fs.mkdirSync(runtimeBase, { recursive: true });
    const tmpRuntime = fs.mkdtempSync(path.join(runtimeBase, '.p5-gw-'));
    const srv = await startLocalServer({
      port: 0,
      runtimeDir: tmpRuntime,
      autoStartDemo: false,
    });
    cleanups.push(async () => {
      await srv.shutdown();
      fs.rmSync(tmpRuntime, { recursive: true, force: true });
    });

    const token = srv.gateway.getAuthToken();
    const headers = { Authorization: `Bearer ${token}` };

    // 1. Live resource guard endpoint
    const resRes = await fetch(`${srv.address.baseUrl}/api/resources`, { headers });
    expect(resRes.status).toBe(200);
    const resJson = (await resRes.json()) as {
      ok: boolean;
      decision: { allowedWorkers: number; telemetry: { ramAvailableBytes: number; diskFreeBytes: number } };
    };
    expect(resJson.ok).toBe(true);
    expect(resJson.decision.telemetry.ramAvailableBytes).toBeGreaterThan(0);
    expect(resJson.decision.telemetry.diskFreeBytes).toBeGreaterThan(0);

    // 2. Connect WS client and start demo-dag
    const ws = new WebSocket(srv.address.wsUrl, [WS_PROTOCOL_V1], {
      headers: {
        Origin: srv.address.baseUrl,
        Authorization: `Bearer ${token}`,
      },
    });
    cleanups.push(() => {
      if (ws.readyState === WebSocket.OPEN) ws.close();
    });

    const messages: ServerMessage[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.on('message', (data) => {
      messages.push(JSON.parse(data.toString('utf8')) as ServerMessage);
    });

    // Reject unknown mission profile
    ws.send(
      JSON.stringify({
        protocolVersion: PROTOCOL_VERSION,
        type: 'mission.start',
        requestId: 'req-bad-mission',
        payload: { missionProfile: 'untrusted-profile' },
      }),
    );

    // Start allowlisted demo-dag
    ws.send(
      JSON.stringify({
        protocolVersion: PROTOCOL_VERSION,
        type: 'mission.start',
        requestId: 'req-demo-dag',
        payload: { missionProfile: 'demo-dag' },
      }),
    );

    // Wait for mission.patch reaching COMPLETED
    const deadline = Date.now() + 15000;
    let completedPatch: Extract<ServerMessage, { type: 'mission.patch' }> | null = null;
    while (Date.now() < deadline) {
      const found = messages.find(
        (m): m is Extract<ServerMessage, { type: 'mission.patch' }> =>
          m.type === 'mission.patch' && m.payload.state === 'COMPLETED',
      );
      if (found) {
        completedPatch = found;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }

    expect(completedPatch).not.toBeNull();
    expect(completedPatch!.payload.tasks.map((t) => t.id).sort()).toEqual([
      'job1',
      'job2',
      'job3',
    ]);
    expect(completedPatch!.payload.tasks.every((t) => t.status === 'COMPLETED')).toBe(true);
    expect(completedPatch!.payload.tasks.every((t) => t.gatePassed === true)).toBe(true);

    // Proof that acceptance gates actually ran on disk
    expect(fs.existsSync(path.join(tmpRuntime, 'workspaces/dag-job1/job1-gate.ok'))).toBe(true);
    expect(fs.existsSync(path.join(tmpRuntime, 'workspaces/dag-job2/job2-gate.ok'))).toBe(true);
    expect(fs.existsSync(path.join(tmpRuntime, 'workspaces/dag-job3/job3-gate.ok'))).toBe(true);

    const badRes = messages.find(
      (m) => m.type === 'command.result' && m.payload.requestId === 'req-bad-mission',
    );
    expect(badRes && badRes.type === 'command.result' && badRes.payload.code).toBe(
      'INVALID_SCHEMA',
    );
  }, 15_000);

  it('launches start-demo.mjs, probes status.mjs, refuses port conflict without killing server, and stops cleanly via stop.mjs', async () => {
    const tmpRuntime = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-p5-ops-'));
    const tmpRuntime2 = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-p5-ops2-'));
    const startScript = path.join(PROJECT_ROOT, 'scripts/launch/start-demo.mjs');
    const statusScript = path.join(PROJECT_ROOT, 'scripts/launch/status.mjs');
    const stopScript = path.join(PROJECT_ROOT, 'scripts/stop/stop.mjs');

    const child = spawn(process.execPath, [startScript], {
      cwd: PROJECT_ROOT,
      env: {
        ...process.env,
        SAS_PORT: '0',
        SAS_RUNTIME_DIR: tmpRuntime,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    cleanups.push(async () => {
      if (child.exitCode === null) {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        await new Promise((r) => setTimeout(r, 300));
      }
      fs.rmSync(tmpRuntime, { recursive: true, force: true });
      fs.rmSync(tmpRuntime2, { recursive: true, force: true });
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    // Wait for printed loopback URL
    let printedUrl: string | null = null;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const m = /(?:Open in browser|Spatial Office URL):\s+(http:\/\/127\.0\.0\.1:\d+)/.exec(stdout);
      if (m) {
        printedUrl = m[1]!;
        break;
      }
      if (child.exitCode !== null) {
        throw new Error(`start-demo exited early (${child.exitCode}): ${stderr}`);
      }
      await new Promise((r) => setTimeout(r, 50));
    }

    expect(printedUrl).not.toBeNull();
    const boundPort = new URL(printedUrl!).port;

    // 1. status.mjs reports RUNNING and healthy
    const statusRes = spawnSync(
      process.execPath,
      [statusScript, '--json', '--runtime-dir', tmpRuntime],
      { cwd: PROJECT_ROOT, encoding: 'utf8' },
    );
    expect(statusRes.status).toBe(0);
    const statusJson = JSON.parse(statusRes.stdout) as {
      running: boolean;
      healthy: boolean;
      baseUrl: string;
      health: { activeSessions: number; roomsCount: number };
    };
    expect(statusJson.running).toBe(true);
    expect(statusJson.healthy).toBe(true);
    expect(statusJson.baseUrl).toBe(printedUrl);
    expect(statusJson.health.activeSessions).toBe(3);

    // 2. Port conflict test: launching another instance on the same port fails cleanly (exit 2)
    // and does NOT kill the running server
    const conflictRes = spawnSync(
      process.execPath,
      [startScript, '--port', boundPort, '--runtime-dir', tmpRuntime2],
      { cwd: PROJECT_ROOT, encoding: 'utf8', timeout: 10000 },
    );
    expect(conflictRes.status).toBe(2);
    expect(conflictRes.stderr).toContain('Refusing to kill unrelated processes');

    // Verify original server is still running & healthy
    const stillHealthy = await fetch(`${printedUrl}/api/health`);
    expect(stillHealthy.status).toBe(200);

    // 3. stop.mjs cleanly terminates the server
    const stopRes = spawnSync(
      process.execPath,
      [stopScript, '--runtime-dir', tmpRuntime],
      { cwd: PROJECT_ROOT, encoding: 'utf8', timeout: 10000 },
    );
    expect(stopRes.status).toBe(0);

    // Wait for child process exit
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once('exit', () => resolve());
    });
    expect(fs.existsSync(path.join(tmpRuntime, 'server.pid.json'))).toBe(false);

    // 4. status.mjs now exits 3 (STOPPED)
    const stoppedRes = spawnSync(
      process.execPath,
      [statusScript, '--json', '--runtime-dir', tmpRuntime],
      { cwd: PROJECT_ROOT, encoding: 'utf8' },
    );
    expect(stoppedRes.status).toBe(3);
  }, 25000);
});
