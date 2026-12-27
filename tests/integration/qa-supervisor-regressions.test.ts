import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { startLocalServer } from '../../apps/engine/src/main.js';
import {
  buildAllowedHosts,
  buildAllowedOrigins,
  parseCookies,
} from '../../apps/engine/src/gateway/security.js';
import { computeRoomPatchChanges } from '../../apps/engine/src/gateway/patch-diff.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '../..');

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    try {
      await fn();
    } catch {
      // ignore cleanup errors
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function waitForHealth(baseUrl: string, timeoutMs = 12_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Engine did not become healthy at ${baseUrl}`);
}

describe('QA Supervisor Backend Regressions (Multi-Floor, Security, tmux, Auto-Resume)', () => {
  it('handles malformed cookies & URL encodings safely and validates Tailscale/loopback origins strictly', () => {
    expect(parseCookies('bad=100%; good=hello%20world; broken=%E0%A4%A')).toEqual({
      bad: '100%',
      good: 'hello world',
      broken: '%E0%A4%A',
    });

    const origins = buildAllowedOrigins(47831, [
      'https://demo-host.tail1234.ts.net:443',
      'https://.ts.net',
      'http://localhost:x@evil.com',
      'https://demo-host.tail1234.ts.net:8443/',
    ]);
    expect(origins.has('https://demo-host.tail1234.ts.net')).toBe(true);
    expect(origins.has('https://demo-host.tail1234.ts.net:8443')).toBe(true);
    expect(origins.has('https://.ts.net')).toBe(false);
    expect(origins.has('http://localhost:x@evil.com')).toBe(false);

    const hosts = buildAllowedHosts(47831, ['https://demo-host.tail1234.ts.net:443']);
    expect(hosts.has('demo-host.tail1234.ts.net')).toBe(true);
  });

  it('supports distinct floorKeys sharing the same cwd, blocks disallowed floor cwd, preserves tmux across edits, and syncs floorKey via WS patch', async () => {
    const runtimeDir = mkTempDir('sas-qa-reg-');
    const sharedDir = path.join(runtimeDir, 'workspaces', 'shared');
    fs.mkdirSync(sharedDir, { recursive: true });

    const server = await startLocalServer({
      host: '127.0.0.1',
      port: 0,
      runtimeDir,
      workspaceRoot: path.join(runtimeDir, 'workspaces'),
      autoStartDemo: false,
    });
    cleanups.push(() => server.shutdown());

    const authHeaders = {
      Authorization: `Bearer ${server.gateway.getAuthToken()}`,
      'Content-Type': 'application/json',
    };

    // 1. Malformed URL encoding & stray '%' cookie must NOT crash the engine
    const badCookieRes = await fetch(`${server.address.baseUrl}/api/health`, {
      headers: { Cookie: 'other=100%; weird=%E0%A4%A' },
    });
    expect(badCookieRes.status).toBe(200);

    const badRoomUrlRes = await fetch(`${server.address.baseUrl}/api/rooms/%E0%A4%A`, {
      headers: authHeaders,
    });
    expect(badRoomUrlRes.status).toBe(400);

    // 2. Strict /api/settings validation rejects non-boolean & unknown keys
    const badSettings = await fetch(`${server.address.baseUrl}/api/settings`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ autoResumeOnBoot: 'false' }),
    });
    expect(badSettings.status).toBe(400);

    // 3. Disallowed floor cwd rejected with 403 UNAUTHORIZED (no realpath oracle)
    const badFloor = await fetch(`${server.address.baseUrl}/api/floors`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ cwd: '/etc/passwd', label: 'Bad' }),
    });
    expect(badFloor.status).toBe(403);

    // 4. Two floors sharing the SAME cwd with distinct floorKeys do NOT collide!
    const f1 = await fetch(`${server.address.baseUrl}/api/floors`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ cwd: sharedDir, label: 'Dept A', floorKey: 'floor-dept-a' }),
    });
    expect(f1.status).toBe(200);
    const f2 = await fetch(`${server.address.baseUrl}/api/floors`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ cwd: sharedDir, label: 'Dept B', floorKey: 'floor-dept-b' }),
    });
    expect(f2.status).toBe(200);
    const f2Json = (await f2.json()) as { floors: Array<{ floorKey: string; label: string }> };
    expect(f2Json.floors.map((f) => f.floorKey)).toEqual(['floor-dept-a', 'floor-dept-b']);

    // Rename Dept A -> order MUST stay ['floor-dept-a', 'floor-dept-b'] via rowid ASC
    const f1Rename = await fetch(`${server.address.baseUrl}/api/floors`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ cwd: sharedDir, label: 'Dept A Renamed', floorKey: 'floor-dept-a' }),
    });
    const f1RenameJson = (await f1Rename.json()) as {
      floors: Array<{ floorKey: string; label: string }>;
    };
    expect(f1RenameJson.floors.map((f) => f.floorKey)).toEqual(['floor-dept-a', 'floor-dept-b']);

    // 5. Create a --tmux shell room on floor-dept-a, rename & move to floor-dept-b ->
    //    MUST preserve tmux profile AND emit floorKey in WS room.patch!
    const created = await server.engine.createRoom({
      name: 'Tmux Ops',
      adapter: 'shell',
      cwd: sharedDir,
      floorKey: 'floor-dept-a',
      args: ['--tmux'],
      autoStart: false,
    });
    expect(created.ok).toBe(true);
    const roomId = created.room!.roomId;
    expect(created.room!.launchArgs).toEqual(['--tmux']);

    // Verify computeRoomPatchChanges emits floorKey
    const patchCheck = computeRoomPatchChanges(created.room!, {
      ...created.room!,
      floorKey: 'floor-dept-b',
    });
    expect(patchCheck.floorKey).toBe('floor-dept-b');

    // Connect WS client to confirm live room.patch carries floorKey
    const ws = new WebSocket(server.address.wsUrl, [
      'spatial-office.v1',
      `auth.${server.gateway.getAuthToken()}`,
    ]);
    cleanups.push(async () => {
      ws.close();
    });
    const wsPatches: Array<{ type: string; roomId?: string; payload?: Record<string, unknown> }> = [];
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as {
        type: string;
        roomId?: string;
        payload?: Record<string, unknown>;
      };
      if (msg.type === 'room.patch') wsPatches.push(msg);
    });

    const editRes = await fetch(`${server.address.baseUrl}/api/rooms/${roomId}`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ name: 'Tmux Ops Renamed', floorKey: 'floor-dept-b' }),
    });
    expect(editRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 150));

    // Confirm profile is STILL tmux (not corrupted to /bin/bash new-session!)
    const prof = server.engine.getProfile(`dyn-${roomId}`);
    expect(prof?.executable.endsWith('tmux')).toBe(true);
    expect(prof?.args[0]).toBe('new-session');

    // Confirm WS broadcast included floorKey change
    const movePatch = wsPatches.find(
      (p) =>
        p.roomId === roomId &&
        (p.payload?.changes as { floorKey?: string } | undefined)?.floorKey === 'floor-dept-b',
    );
    expect(movePatch).toBeDefined();

    // 6. Built-in room-001 Apply & Restart with tmux works cleanly
    const builtInPatch = await fetch(`${server.address.baseUrl}/api/rooms/room-001`, {
      method: 'PATCH',
      headers: authHeaders,
      body: JSON.stringify({ args: ['--tmux'] }),
    });
    expect(builtInPatch.status).toBe(200);
    const builtInJson = (await builtInPatch.json()) as { room: { defaultProfileId: string; launchArgs: string[] } };
    expect(builtInJson.room.defaultProfileId).toBe('dyn-room-001');
    expect(builtInJson.room.launchArgs).toEqual(['--tmux']);
  });

  it('auto-resumes ONLY previously running rooms across real start-demo.mjs --no-demo restart (respects manual Stop & deleted demo rooms)', async () => {
    const runtimeDir = mkTempDir('sas-qa-launcher-');
    const wsDir = path.join(runtimeDir, 'workspaces', 'work');
    fs.mkdirSync(wsDir, { recursive: true });
    const port = 47921;
    const baseUrl = `http://127.0.0.1:${port}`;
    const launcher = path.join(PROJECT_ROOT, 'scripts/launch/start-demo.mjs');

    const launch = () => {
      const child = spawn(
        process.execPath,
        [launcher, '--host', '127.0.0.1', '--port', String(port), '--runtime-dir', runtimeDir, '--no-demo'],
        { cwd: PROJECT_ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      return child;
    };

    const stopProc = async (child: ReturnType<typeof spawn>) => {
      if (child.exitCode !== null) return;
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 4000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    };

    const getCookieAndToken = async () => {
      const htmlRes = await fetch(`${baseUrl}/`);
      const setCookie = htmlRes.headers.get('set-cookie') ?? '';
      const cookiePair = setCookie.split(';')[0] ?? '';
      const bootRes = await fetch(`${baseUrl}/api/auth/bootstrap`, {
        headers: { Cookie: cookiePair },
      });
      const boot = (await bootRes.json()) as { token: string };
      return { Authorization: `Bearer ${boot.token}`, 'Content-Type': 'application/json' };
    };

    // Boot 1
    const proc1 = launch();
    cleanups.push(() => stopProc(proc1));
    await waitForHealth(baseUrl);
    const headers1 = await getCookieAndToken();

    // Delete built-in room-003 so we prove it does NOT resurrect on Boot 2
    const delDemo = await fetch(`${baseUrl}/api/rooms/room-003`, {
      method: 'DELETE',
      headers: headers1,
    });
    expect(delDemo.status).toBe(200);

    // Create Room A (left running) and Room B (started then manually stopped)
    const resA = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: headers1,
      body: JSON.stringify({ name: 'Keep Running', adapter: 'shell', cwd: wsDir, autoStart: true }),
    });
    const roomA = ((await resA.json()) as { room: { roomId: string } }).room;

    const resB = await fetch(`${baseUrl}/api/rooms`, {
      method: 'POST',
      headers: headers1,
      body: JSON.stringify({ name: 'Manually Stopped', adapter: 'shell', cwd: wsDir, autoStart: true }),
    });
    const roomB = ((await resB.json()) as { room: { roomId: string; runId: string; version: number } }).room;

    await new Promise((r) => setTimeout(r, 400));

    // Manually stop Room B
    const curB = await (
      await fetch(`${baseUrl}/api/rooms/${roomB.roomId}`, { headers: headers1 })
    ).json() as { room: { runId: string; version: number } };
    const stopB = await fetch(`${baseUrl}/api/rooms/${roomB.roomId}/stop`, {
      method: 'POST',
      headers: headers1,
      body: JSON.stringify({ runId: curB.room.runId, expectedVersion: curB.room.version }),
    });
    expect(stopB.status).toBe(200);

    // Shut down Boot 1 cleanly
    await stopProc(proc1);

    // Boot 2 on the exact same runtimeDir via start-demo.mjs --no-demo
    const proc2 = launch();
    cleanups.push(() => stopProc(proc2));
    await waitForHealth(baseUrl);
    await new Promise((r) => setTimeout(r, 600));
    const headers2 = await getCookieAndToken();

    const roomsAfter = (
      await (await fetch(`${baseUrl}/api/rooms`, { headers: headers2 })).json()
    ) as { rooms: Array<{ roomId: string; process: { status: string }; status: string }> };

    const afterA = roomsAfter.rooms.find((r) => r.roomId === roomA.roomId);
    const afterB = roomsAfter.rooms.find((r) => r.roomId === roomB.roomId);
    const resurrectedDemo = roomsAfter.rooms.find((r) => r.roomId === 'room-003');

    expect(afterA?.process.status).toBe('RUNNING');
    expect(['STOPPED', 'EXITED']).toContain(afterB?.process.status);
    expect(resurrectedDemo).toBeUndefined();

    await stopProc(proc2);
  }, 25_000);
});
