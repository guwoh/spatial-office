import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { startLocalServer } from '../../apps/engine/dist/main.js';

const PROJECT_ROOT = path.resolve(import.meta.dirname, '../..');
const ARTIFACTS_P3_DIR = path.join(PROJECT_ROOT, 'artifacts/p3');

test.describe('P3 Spatial Office & E2E UI', () => {
  let tmpDir: string;
  let baseUrl: string;
  let shutdown: () => Promise<void>;
  let gatewayRef: Awaited<ReturnType<typeof startLocalServer>>['gateway'];
  let engineRef: Awaited<ReturnType<typeof startLocalServer>>['engine'];

  test.beforeAll(async () => {
    fs.mkdirSync(ARTIFACTS_P3_DIR, { recursive: true });
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spatial-as-p3-e2e-'));
    const server = await startLocalServer({
      host: '127.0.0.1',
      port: 0,
      dbPath: path.join(tmpDir, 'engine.sqlite'),
      workspaceRoot: path.join(tmpDir, 'workspaces'),
      staticDir: path.join(PROJECT_ROOT, 'apps/dashboard/dist'),
      autoStartDemo: true,
    });
    baseUrl = server.address.baseUrl;
    shutdown = server.shutdown;
    gatewayRef = server.gateway;
    engineRef = server.engine;
  });

  test.afterAll(async () => {
    if (shutdown) {
      await shutdown();
    }
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('renders isometric office, enforces zero overview terminal leaks, drives live PTY & manual approval, and captures screenshots', async ({
    page,
  }) => {
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const externalRequests: string[] = [];
    let overviewTerminalOutputFrames = 0;
    let inOverviewMode = true;

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });
    page.on('request', (req) => {
      const url = req.url();
      if (
        !url.startsWith('http://127.0.0.1') &&
        !url.startsWith('http://localhost') &&
        !url.startsWith('ws://127.0.0.1') &&
        !url.startsWith('ws://localhost') &&
        !url.startsWith('data:') &&
        !url.startsWith('blob:')
      ) {
        externalRequests.push(url);
      }
    });
    page.on('websocket', (ws) => {
      ws.on('framereceived', (frame) => {
        if (typeof frame.payload !== 'string') return;
        if (inOverviewMode && frame.payload.includes('"type":"terminal.output"')) {
          overviewTerminalOutputFrames += 1;
        }
      });
    });

    await page.setViewportSize({ width: 1366, height: 768 });
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });

    // 1. Wait for CONNECTED and all 3 live rooms to reach expected states
    await expect(page.getByTestId('connection-status')).toHaveText('CONNECTED');
    await expect(page.getByTestId('count-total')).toContainText('3');
    await expect(page.getByTestId('room-item-room-001')).toHaveAttribute(
      'data-room-status',
      'IDLE',
    );
    await expect(page.getByTestId('room-item-room-002')).toHaveAttribute(
      'data-room-status',
      'WORKING',
    );
    await expect(page.getByTestId('room-item-room-003')).toHaveAttribute(
      'data-room-status',
      'WAITING_INPUT',
    );
    await expect(page.getByTestId('count-working')).toContainText('1');
    await expect(page.getByTestId('count-waiting')).toContainText('1');
    await expect(page.getByTestId('count-idle')).toContainText('1');

    // Verify PixiJS canvas rendered with 3 rooms
    const canvasHost = page.getByTestId('spatial-canvas-host');
    await expect(canvasHost).toHaveAttribute('data-rendered-rooms', '3');
    const pixiCanvas = page.getByTestId('spatial-pixi-canvas');
    await expect(pixiCanvas).toBeVisible();
    const canvasBox = await pixiCanvas.boundingBox();
    expect(canvasBox).not.toBeNull();
    expect(canvasBox!.width).toBeGreaterThan(500);
    expect(canvasBox!.height).toBeGreaterThan(400);

    // Wait briefly so PixiJS renders a few animated frames, then verify zero terminal.output frames in overview
    await page.waitForTimeout(400);
    expect(overviewTerminalOutputFrames).toBe(0);

    // Capture desktop 1366x768 overview screenshot
    await page.screenshot({
      path: path.join(ARTIFACTS_P3_DIR, 'overview.png'),
      fullPage: false,
    });

    // 2. Test Zoom In, Pan, and Reset View
    const initialZoom = Number(await canvasHost.getAttribute('data-zoom'));
    const initialPanX = Number(await canvasHost.getAttribute('data-pan-x'));
    await page.getByTestId('btn-zoom-in').click();
    const zoomedIn = Number(await canvasHost.getAttribute('data-zoom'));
    expect(zoomedIn).toBeGreaterThan(initialZoom);

    // Drag pan on canvas background corner
    const hostBox = await canvasHost.boundingBox();
    expect(hostBox).not.toBeNull();
    await page.mouse.move(hostBox!.x + 40, hostBox!.y + 40);
    await page.mouse.down();
    await page.mouse.move(hostBox!.x + 120, hostBox!.y + 90, { steps: 5 });
    await page.mouse.up();
    const pannedX = Number(await canvasHost.getAttribute('data-pan-x'));
    expect(pannedX).not.toBe(initialPanX);

    await page.getByTestId('btn-reset-view').click();
    const resetZoom = Number(await canvasHost.getAttribute('data-zoom'));
    expect(Math.abs(resetZoom - initialZoom)).toBeLessThanOrEqual(0.02);

    // 3. Click room-001 (Interactive Shell) directly on the PixiJS isometric canvas
    inOverviewMode = false;
    const hit1Attr = await canvasHost.getAttribute('data-room-hit-room-001');
    expect(hit1Attr).toBeTruthy();
    const [h1x, h1y] = hit1Attr!.split(',').map(Number);
    await page.mouse.click(hostBox!.x + h1x!, hostBox!.y + h1y!);

    await expect(page.getByTestId('room-drawer')).toHaveAttribute('data-room-id', 'room-001');
    await expect(page.getByTestId('xterm-container')).toBeVisible();

    // Send a real shell command to the live PTY and verify echoed output in xterm
    await page.getByTestId('quick-input-field').fill('echo SPATIAL_P3_PTY_OK');
    await page.getByTestId('quick-input-send').click();
    await expect(page.locator('.xterm-rows')).toContainText('SPATIAL_P3_PTY_OK');

    // 4. Select room-003 (Approval Gate, WAITING_INPUT) via accessible room list
    await page.getByTestId('room-item-room-003').click();
    await expect(page.getByTestId('room-drawer')).toHaveAttribute('data-room-id', 'room-003');
    await expect(page.getByTestId('prompt-banner')).toBeVisible();
    await expect(page.getByTestId('prompt-banner')).toContainText('Proceed with apply-patch?');
    await expect(page.locator('.xterm-rows')).toContainText('[MOCK:PROMPT]');

    // Capture desktop 1366x768 terminal drill-down screenshot (with Waiting Input + real xterm output)
    await page.screenshot({
      path: path.join(ARTIFACTS_P3_DIR, 'terminal.png'),
      fullPage: false,
    });

    // Resolve waiting-input manually via explicit 'yes' button
    await page.getByTestId('prompt-option-yes').click();
    await expect(page.getByTestId('prompt-banner')).toBeHidden();
    await expect(page.getByTestId('drawer-room-status')).toContainText('DONE');
    await expect(page.locator('.xterm-rows')).toContainText('[MOCK:PROMPT_ACCEPTED]');

    // 5. Test Stop / Start / Restart controls on room-002 (Build Worker)
    const getRoom = (id: string) =>
      engineRef.listRooms().find((r) => r.roomId === id);

    await page.getByTestId('room-item-room-002').click();
    await expect(page.getByTestId('room-drawer')).toHaveAttribute('data-room-id', 'room-002');
    const origRunId = getRoom('room-002')?.runId;
    expect(origRunId).toBeTruthy();

    await page.getByTestId('btn-room-stop').click();
    await expect(page.getByTestId('drawer-room-status')).toContainText('CLOSED');
    await expect(page.getByTestId('btn-room-start')).toBeEnabled();

    await page.getByTestId('btn-room-start').click();
    await expect(page.getByTestId('drawer-room-status')).toContainText('WORKING');
    const startedRunId = getRoom('room-002')?.runId;
    expect(startedRunId).toBeTruthy();
    expect(startedRunId).not.toBe(origRunId);

    await page.getByTestId('btn-room-restart').click();
    await expect
      .poll(() => getRoom('room-002')?.runId)
      .not.toBe(startedRunId);

    // 6. Test keyboard navigation (Escape closes drawer, ArrowDown + Enter selects next room)
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('room-drawer')).toBeHidden();

    const firstCard = page.getByTestId('room-item-room-001');
    await firstCard.focus();
    await page.keyboard.press('ArrowDown');
    await expect(page.getByTestId('room-item-room-002')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('room-drawer')).toHaveAttribute('data-room-id', 'room-002');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('room-drawer')).toBeHidden();

    // 7. Test page reload preserves Engine sessions without killing/duplicating runs
    const run1BeforeReload = getRoom('room-001')?.runId;
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('connection-status')).toHaveText('CONNECTED');
    expect(getRoom('room-001')?.runId).toBe(run1BeforeReload);

    // 8. Test disconnect/reconnect resilience (drop WS connections on gateway -> client auto-reconnects)
    gatewayRef.disconnectAllClients(1012, 'e2e-reconnect-drill');
    // First confirm client actually observes disconnect/reconnecting state, then recovers CONNECTED
    await expect(page.getByTestId('connection-status')).not.toHaveText('CONNECTED', {
      timeout: 5_000,
    });
    await expect(page.getByTestId('connection-status')).toHaveText('CONNECTED', {
      timeout: 10_000,
    });
    await expect(page.getByTestId('count-total')).toContainText('3');
    expect(getRoom('room-001')?.runId).toBe(run1BeforeReload);

    // 9. Test Narrow 390x844 viewport responsiveness + capture narrow.png
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);

    // Verify no horizontal overflow on narrow viewport
    const overflowOffice = await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    );
    expect(overflowOffice).toBe(true);

    // Switch to Rooms list tab on narrow viewport, verify accessible list, then switch back to Spatial Office
    await page.getByTestId('tab-narrow-list').click();
    await expect(page.getByTestId('room-item-room-001')).toBeVisible();
    await expect(page.getByTestId('room-item-room-002')).toBeVisible();

    await page.screenshot({
      path: path.join(ARTIFACTS_P3_DIR, 'narrow.png'),
      fullPage: false,
    });

    // Open drawer on narrow viewport and verify it fits cleanly without overflow
    await page.getByTestId('room-item-room-001').click();
    await expect(page.getByTestId('room-drawer')).toBeVisible();
    const overflowDrawer = await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    );
    expect(overflowDrawer).toBe(true);
    await page.getByTestId('btn-close-drawer').click();
    await expect(page.getByTestId('room-drawer')).toBeHidden();

    // Final browser hygiene assertions
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
    expect(externalRequests).toEqual([]);
  });
});
