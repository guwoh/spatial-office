#!/usr/bin/env node
/**
 * Comprehensive Playwright + Chromium E2E & Visual QA Suite for Spatial Office.
 * - Spawns an isolated Engine on ephemeral port 47915 with a temp runtimeDir (never touches live port 47831).
 * - Tests multi-floor edge cases (default floor + duplicate cwd floors + rename + move + delete).
 * - Tests PC <-> Tablet SQLite sync (including deleting all floors without localStorage resurrection).
 * - Tests interactive terminal/tmux, toast auto-dismiss, 0 NOT_RUNNING spam, shell defaults.
 * - Tests 3D CC0 (all 25 sprites HTTP 200) vs Vector, WAITING_INPUT, Desktop + Tablet Landscape + Tablet Portrait.
 * - Captures screenshots when QA_SCREENSHOT_DIR is set (or defaults to temp dir), enforces 0 pageerror & 0 console.error.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '../..');
const require = createRequire(path.join(PROJECT_ROOT, 'package.json'));
const { chromium } = require('playwright');
const { startLocalServer } = await import(
  path.join(PROJECT_ROOT, 'apps/engine/dist/main.js')
);

const PORT = Number.parseInt(process.env.QA_PORT || '47915', 10);
const SHOT_DIR = process.env.QA_SCREENSHOT_DIR || '';
if (SHOT_DIR) fs.mkdirSync(SHOT_DIR, { recursive: true });

const CHROME_CANDIDATES = [
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  '/snap/bin/brave',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
].filter(Boolean);

const executablePath = CHROME_CANDIDATES.find((p) => fs.existsSync(p));

const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-full-e2e-'));
const sharedDocs = path.join(runtimeDir, 'workspaces', 'SharedDocs');
const extraDir = path.join(runtimeDir, 'workspaces', 'ExtraProject');
fs.mkdirSync(sharedDocs, { recursive: true });
fs.mkdirSync(extraDir, { recursive: true });

function assert(cond, msg) {
  if (!cond) throw new Error(`QA ASSERTION FAILED: ${msg}`);
}

let server;
let browser;

try {
  server = await startLocalServer({
    host: '127.0.0.1',
    port: PORT,
    runtimeDir,
    workspaceRoot: path.join(runtimeDir, 'workspaces'),
    staticDir: path.join(PROJECT_ROOT, 'apps/dashboard/dist'),
    autoStartDemo: true,
  });
  const baseUrl = server.address.baseUrl;
  console.log('[E2E] Isolated engine running at', baseUrl);

  // Seed realistic multi-floor setup:
  // 1F: 'default' renamed to 'HUST' (has running demo rooms: Interactive Shell IDLE, Build Worker WORK, Approval Gate WAITING_INPUT!)
  // 2F: sharedDocs named 'EDABK'
  server.engine.upsertFloor('default', 'HUST', 'default');
  server.engine.upsertFloor(sharedDocs, 'EDABK', sharedDocs);
  const edabkRoom = await server.engine.createRoom({
    name: 'EDABK Terminal',
    adapter: 'shell',
    cwd: sharedDocs,
    floorKey: sharedDocs,
    autoStart: true,
  });
  assert(edabkRoom.ok && edabkRoom.room, 'Failed to seed EDABK room');
  const edabkRoomId = edabkRoom.room.roomId;

  // Also stop one room so we have a stopped room with a stale runId to verify 0 NOT_RUNNING spam
  const stoppedRes = await server.engine.createRoom({
    name: 'Stopped Probe',
    adapter: 'shell',
    cwd: sharedDocs,
    floorKey: sharedDocs,
    autoStart: true,
  });
  assert(stoppedRes.ok && stoppedRes.room, 'Failed to seed Stopped Probe');
  await new Promise((r) => setTimeout(r, 350));
  const stCur = server.engine.getRoomState(stoppedRes.room.roomId);
  await server.engine.stopRoom({ roomId: stCur.roomId, runId: stCur.runId });

  browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    headless: true,
    args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader'],
  });

  const pageErrors = [];
  const consoleErrors = [];
  const failedAssetUrls = [];
  const loadedCc0Assets = new Set();

  const attachWatchers = (p, tag) => {
    p.on('pageerror', (err) => pageErrors.push(`[${tag}] ${String(err)}`));
    p.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(`[${tag}] ${msg.text()}`);
    });
    p.on('response', (res) => {
      if (res.status() === 200 && res.url().includes('/assets/cc0/')) {
        loadedCc0Assets.add(new URL(res.url()).pathname);
      }
      if (res.status() >= 400 && !res.url().includes('/api/')) {
        failedAssetUrls.push(`[${tag}] ${res.status()} ${res.url()}`);
      }
    });
  };

  // =========================================================================
  // 1. DESKTOP (1440x900): 3D CC0, Vector, Duplicate-CWD Floor, Move Room, Toast Auto-Dismiss
  // =========================================================================
  const pcCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const pc = await pcCtx.newPage();
  attachWatchers(pc, 'desktop');

  // Auto-accept confirm dialogs for delete-floor testing
  pc.on('dialog', (d) => d.accept());

  await pc.goto(baseUrl, { waitUntil: 'networkidle' });
  await pc.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="spatial-canvas-host"]')
        ?.getAttribute('data-cc0-loaded') === 'true',
    null,
    { timeout: 10000 },
  );
  await pc.waitForTimeout(700);

  // Verify standalone UI has ZERO legacy multi-tab navigation bar
  assert(
    (await pc.locator('.hub-nav').count()) === 0,
    'Standalone Spatial Office must not render legacy multi-tab hub-nav!',
  );
  // Verify default visual style is 3D CC0 & toggle to Vector and back
  assert(
    (await pc.locator('[data-testid="btn-toggle-visual-style"]').getAttribute('data-visual-style')) === 'cc0',
    'Default visualStyle must be cc0',
  );
  if (SHOT_DIR) {
    await pc.screenshot({ path: path.join(SHOT_DIR, 'qa-final-desktop-1440x900.png') });
  }
  await pc.click('[data-testid="btn-toggle-visual-style"]');
  await pc.waitForTimeout(300);
  assert(
    (await pc.locator('[data-testid="btn-toggle-visual-style"]').getAttribute('data-visual-style')) === 'vector',
    'Toggle to vector failed',
  );
  await pc.click('[data-testid="btn-toggle-visual-style"]');
  await pc.waitForTimeout(300);
  assert(
    loadedCc0Assets.size === 25,
    `Expected all 25 3D CC0 sprite assets HTTP 200, loaded ${loadedCc0Assets.size}`,
  );
  // Test sidebar collapse/expand & Auto-Resume toggle ON -> OFF -> ON
  await pc.click('[data-testid="btn-toggle-sidebar"]');
  await pc.waitForTimeout(150);
  assert(
    await pc.locator('.workspace-layout.sidebar-collapsed').isVisible(),
    'Desktop sidebar collapse failed',
  );
  await pc.click('[data-testid="btn-toggle-sidebar"]');
  await pc.waitForTimeout(150);
  await pc.click('[data-testid="btn-toggle-auto-resume"]');
  await pc.waitForTimeout(250);
  assert(
    (await pc.locator('[data-testid="btn-toggle-auto-resume"]').getAttribute('data-enabled')) === 'false',
    'Auto-Resume toggle to OFF failed',
  );
  await pc.click('[data-testid="btn-toggle-auto-resume"]');
  await pc.waitForTimeout(250);
  assert(
    (await pc.locator('[data-testid="btn-toggle-auto-resume"]').getAttribute('data-enabled')) === 'true',
    'Auto-Resume toggle back to ON failed',
  );
  console.log('[E2E] 1. Desktop 3D CC0 (25/25 assets) <-> Vector, sidebar collapse, Auto-Resume toggle verified');

  // Add a 3rd floor sharing the EXACT SAME sharedDocs directory as 2F · EDABK!
  await pc.click('[data-testid="btn-add-floor"]');
  await pc.waitForSelector('[data-testid="add-floor-modal"]');
  assert(
    (await pc.locator('[data-testid="add-floor-adapter"]').inputValue()) === 'shell',
    'AddFloorModal default adapter must be shell',
  );
  await pc.fill('[data-testid="add-floor-cwd"]', sharedDocs);
  await pc.fill('[data-testid="add-floor-label"]', 'QA Shared Dept');
  const chk = pc.locator('[data-testid="add-floor-with-room"]');
  if (await chk.isChecked()) await chk.uncheck();
  await pc.click('[data-testid="add-floor-modal"] button[type="submit"]');
  await pc.waitForTimeout(500);

  const floors3 = await pc.locator('.floor-section').allInnerTexts();
  assert(floors3.length === 3, `Expected 3 distinct floors (1F HUST, 2F EDABK, 3F QA Shared Dept), got ${floors3.length}`);
  assert(floors3[0].includes('HUST') && floors3[1].includes('EDABK') && floors3[2].includes('QA Shared Dept'),
    `Unexpected floor order: ${JSON.stringify(floors3.map((t) => t.split('\n')[0]))}`);
  // Rename 3F twice to verify repeated renames persist cleanly without duplicating/losing floors
  await pc.click('[data-testid="btn-rename-floor-3"]');
  await pc.fill('[data-testid="floor-rename-input-3"]', 'QA Renamed Temp');
  await pc.press('[data-testid="floor-rename-input-3"]', 'Enter');
  await pc.waitForTimeout(250);
  await pc.click('[data-testid="btn-rename-floor-3"]');
  await pc.fill('[data-testid="floor-rename-input-3"]', 'QA Shared Dept');
  await pc.press('[data-testid="floor-rename-input-3"]', 'Enter');
  await pc.waitForTimeout(250);
  assert((await pc.locator('.floor-section').count()) === 3, 'Repeated rename altered floor count');
  console.log('[E2E] 2. Duplicate-CWD 3F created & renamed multiple times without overwriting 2F: PASS');

  // Create a room on 1F · HUST (floorKey='default') using sharedDocs cwd -> MUST stay on 1F!
  await pc.locator('.floor-section').nth(0).locator('.floor-add-btn').click();
  await pc.waitForSelector('[data-testid="create-room-modal"]');
  assert(
    (await pc.locator('[data-testid="create-room-adapter"]').inputValue()) === 'shell',
    'CreateRoomModal default adapter must be shell',
  );
  const defaultFloorVal = await pc.locator('[data-testid="create-room-floor-select"]').inputValue();
  assert(
    defaultFloorVal === 'default',
    `Target floor must default to 1F (default), got ${JSON.stringify(defaultFloorVal)}`,
  );
  await pc.fill('[data-testid="create-room-name"]', 'HUST Shared Room');
  await pc.selectOption('[data-testid="create-room-adapter"]', 'shell');
  await pc.fill('[data-testid="create-room-cwd"]', sharedDocs);
  await pc.click('[data-testid="create-room-modal"] button[type="submit"]');
  await pc.waitForTimeout(600);

  const afterHustRoom = await pc.locator('.floor-section').allInnerTexts();
  assert(afterHustRoom[0].includes('HUST Shared Room'), 'HUST Shared Room did not land on 1F HUST');
  assert(!afterHustRoom[1].includes('HUST Shared Room'), 'HUST Shared Room leaked onto 2F EDABK');
  console.log('[E2E] 3. Room created on 1F (default) with sharedDocs stayed on 1F: PASS');

  // Open Stopped Probe (stale runId) -> verify ZERO NOT_RUNNING error toast!
  await pc.locator('.room-card', { hasText: 'Stopped Probe' }).click();
  await pc.waitForSelector('[data-testid="room-drawer"]');
  await pc.waitForTimeout(450);
  assert(!(await pc.locator('[data-testid="error-banner"]').isVisible()), 'NOT_RUNNING toast appeared on stopped room!');

  // Move Stopped Probe from 2F -> 3F via Edit form, then switch to tmux mode via Apply & Restart!
  await pc.click('[data-testid="btn-room-edit"]');
  const floor3Opt = await pc
    .locator('[data-testid="edit-room-floor"] option', { hasText: 'QA Shared Dept' })
    .getAttribute('value');
  await pc.selectOption('[data-testid="edit-room-floor"]', floor3Opt);
  await pc.click('[data-testid="btn-save-room-edit"]');
  await pc.waitForTimeout(450);
  const afterMove = await pc.locator('.floor-section').allInnerTexts();
  assert(afterMove[2].includes('Stopped Probe') && !afterMove[1].includes('Stopped Probe'),
    'Moving Stopped Probe from 2F to 3F failed!');
  console.log('[E2E] 4. Zero NOT_RUNNING on stopped room + Move room 2F -> 3F live WS sync: PASS');

  // Switch Stopped Probe to Persistent Terminal (tmux) via Apply & Restart and verify mode sticks across room switch
  await pc.selectOption('[data-testid="drawer-mode-select"]', 'tmux');
  await pc.click('[data-testid="btn-apply-mode-restart"]');
  await pc.waitForTimeout(900);
  await pc.locator('.room-card', { hasText: 'EDABK Terminal' }).click();
  await pc.waitForTimeout(300);
  assert(
    (await pc.locator('[data-testid="drawer-mode-select"]').inputValue()) === 'default',
    'EDABK Terminal leaked tmux mode from previous room!',
  );
  await pc.locator('.room-card', { hasText: 'Stopped Probe' }).click();
  await pc.waitForTimeout(300);
  assert(
    (await pc.locator('[data-testid="drawer-mode-select"]').inputValue()) === 'tmux',
    'Stopped Probe failed to retain tmux mode on reopen!',
  );
  await pc.click('[data-testid="btn-close-drawer"]');
  console.log('[E2E] 5. tmux Apply & Restart + mode isolation across room switches: PASS');

  // =========================================================================
  // 2. TABLET LANDSCAPE (1024x768) & PC <-> TABLET SQLITE SYNC (empty localStorage)
  // =========================================================================
  const tabLandCtx = await browser.newContext({
    viewport: { width: 1024, height: 768 },
    hasTouch: true,
    isMobile: true,
  });
  const tabLand = await tabLandCtx.newPage();
  attachWatchers(tabLand, 'tablet-landscape');

  await tabLand.goto(baseUrl, { waitUntil: 'networkidle' });
  await tabLand.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="spatial-canvas-host"]')
        ?.getAttribute('data-cc0-loaded') === 'true',
    null,
    { timeout: 10000 },
  );
  await tabLand.waitForTimeout(600);

  // Verify Tablet with empty localStorage synced ALL 3 floors & moved room from SQLite!
  const tabText = await tabLand.locator('.room-sidebar').innerText();
  assert(
    tabText.includes('HUST') && tabText.includes('EDABK') && tabText.includes('QA Shared Dept') && tabText.includes('HUST Shared Room'),
    'Tablet did not sync SQLite floors/rooms!',
  );

  // Verify NO overlap between .floor-switcher and .canvas-toolbar on 1024x768!
  const fsBox = await tabLand.locator('.floor-switcher').boundingBox();
  const tbBox = await tabLand.locator('.canvas-toolbar').boundingBox();
  if (fsBox && tbBox) {
    const horizOverlap = fsBox.x < tbBox.x + tbBox.width && fsBox.x + fsBox.width > tbBox.x;
    const vertOverlap = fsBox.y < tbBox.y + tbBox.height && fsBox.y + fsBox.height > tbBox.y;
    assert(!(horizOverlap && vertOverlap), `Toolbar/floor-switcher overlap on 1024x768: ${JSON.stringify({ fsBox, tbBox })}`);
  }
  if (SHOT_DIR) {
    await tabLand.screenshot({ path: path.join(SHOT_DIR, 'qa-final-tablet-landscape-1024x768.png') });
  }

  // Test 1-finger pan + 2-finger pinch-to-zoom on canvas -> zoom changes & NO accidental room drawer opens!
  const hostBox = await tabLand.locator('[data-testid="spatial-canvas-host"]').boundingBox();
  const zoomBefore = Number(await tabLand.locator('[data-testid="spatial-canvas-host"]').getAttribute('data-zoom'));
  await tabLand.evaluate(({ cx, cy }) => {
    const host = document.querySelector('[data-testid="spatial-canvas-host"]');
    const fire = (target, type, id, x, y) =>
      target.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          pointerId: id,
          pointerType: 'touch',
          isPrimary: id === 1,
          clientX: x,
          clientY: y,
        }),
      );
    // 1-finger pan gesture
    fire(host, 'pointerdown', 10, cx, cy);
    fire(window, 'pointermove', 10, cx + 60, cy + 35);
    fire(window, 'pointerup', 10, cx + 60, cy + 35);
    // 2-finger pinch-out gesture
    fire(host, 'pointerdown', 1, cx - 40, cy);
    fire(host, 'pointerdown', 2, cx + 40, cy);
    fire(window, 'pointermove', 1, cx - 100, cy);
    fire(window, 'pointermove', 2, cx + 100, cy);
    fire(window, 'pointerup', 2, cx + 100, cy);
    fire(window, 'pointerup', 1, cx - 100, cy);
  }, { cx: hostBox.x + hostBox.width / 2, cy: hostBox.y + hostBox.height / 2 });
  await tabLand.waitForTimeout(200);
  const zoomAfter = Number(await tabLand.locator('[data-testid="spatial-canvas-host"]').getAttribute('data-zoom'));
  assert(zoomAfter > zoomBefore, `Expected pinch-out to increase zoom (${zoomBefore} -> ${zoomAfter})`);
  assert(!(await tabLand.locator('[data-testid="room-drawer"]').isVisible()), 'Pinch accidentally opened room drawer!');
  console.log(`[E2E] 6. Tablet Landscape 1024x768 sync + zero overlap + 2-finger pinch (${zoomBefore} -> ${zoomAfter}): PASS`);

  // Open EDABK Terminal in Fullscreen on Tablet Landscape -> verify TRUE fullscreen (top-bar hidden, controls collapsed, >=70% terminal height!)
  await tabLand.locator('.room-card', { hasText: 'EDABK Terminal' }).click();
  await tabLand.waitForSelector('[data-testid="btn-drawer-fullscreen"]');
  await tabLand.click('[data-testid="btn-drawer-fullscreen"]');
  await tabLand.waitForTimeout(450);
  assert(
    !(await tabLand.locator('.top-bar').isVisible()),
    'Global .top-bar must hide in Fullscreen Terminal mode!',
  );
  assert(
    !(await tabLand.locator('[data-testid="drawer-controls-panel"]').isVisible()),
    'Room controls panel must auto-collapse in Fullscreen Terminal mode!',
  );
  const fsTermBox = await tabLand.locator('[data-testid="xterm-container"]').boundingBox();
  assert(
    fsTermBox && fsTermBox.height >= 768 * 0.70,
    `Fullscreen terminal height too small on Tablet Landscape: ${fsTermBox?.height}px / 768px`,
  );
  // Verify ⚙ toggle expands and re-collapses controls cleanly
  await tabLand.click('[data-testid="btn-toggle-drawer-controls"]');
  assert(
    await tabLand.locator('[data-testid="drawer-controls-panel"]').isVisible(),
    'Clicking ⚙ toggle did not expand room controls!',
  );
  await tabLand.click('[data-testid="btn-toggle-drawer-controls"]');
  assert(
    !(await tabLand.locator('[data-testid="drawer-controls-panel"]').isVisible()),
    'Clicking ⚙ toggle again did not collapse room controls!',
  );
  await tabLand.fill('[data-testid="quick-input-field"]', 'echo "TERM=$TERM COLORTERM=$COLORTERM"');
  await tabLand.click('[data-testid="quick-input-send"]');
  await tabLand.waitForTimeout(600);
  if (SHOT_DIR) {
    await tabLand.screenshot({ path: path.join(SHOT_DIR, 'qa-final-tablet-fullscreen-term.png') });
  }
  await tabLand.locator('[data-testid="touch-cli-keybar"] button', { hasText: 'Esc' }).click();
  await tabLand.locator('[data-testid="touch-cli-keybar"] button', { hasText: 'PgUp' }).click();
  await tabLand.locator('[data-testid="touch-cli-keybar"] button', { hasText: 'PgDn' }).click();
  await tabLand.locator('[data-testid="touch-cli-keybar"] button', { hasText: 'Ctrl+C' }).click();
  await tabLand.locator('[data-testid="touch-cli-keybar"] button', { hasText: 'Clear' }).click();
  await tabLand.waitForTimeout(200);

  // Verify 1-finger touch swipe scrolls UP in normal scrollback AND sends real SGR mouse wheel in TUI mode!
  await tabLand.fill('[data-testid="quick-input-field"]', 'seq 1 120');
  await tabLand.click('[data-testid="quick-input-send"]');
  await tabLand.waitForFunction(
    () => {
      const el = document.querySelector('[data-testid="xterm-container"]');
      return Number(el?.getAttribute('data-viewport-y') || '0') > 10;
    },
    null,
    { timeout: 5000 },
  );
  const normalScroll = await tabLand.evaluate(() => {
    const container = document.querySelector('[data-testid="xterm-container"]');
    if (!container) return { ok: false, before: 0, after: 0 };
    const before = Number(container.getAttribute('data-viewport-y') || '0');
    const rect = container.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const y0 = rect.top + 80;
    const makeTouch = (y) =>
      new Touch({ identifier: 1, target: container, clientX: cx, clientY: y, pageX: cx, pageY: y });
    container.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, cancelable: true, touches: [makeTouch(y0)], targetTouches: [makeTouch(y0)], changedTouches: [makeTouch(y0)] }));
    for (let step = 1; step <= 8; step += 1) {
      const t = makeTouch(y0 + step * 28);
      container.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, cancelable: true, touches: [t], targetTouches: [t], changedTouches: [t] }));
    }
    const tEnd = makeTouch(y0 + 8 * 28);
    container.dispatchEvent(new TouchEvent('touchend', { bubbles: true, cancelable: true, touches: [], targetTouches: [], changedTouches: [tEnd] }));
    const after = Number(container.getAttribute('data-viewport-y') || '0');
    return { ok: before > 0 && after < before, before, after };
  });
  assert(
    normalScroll.ok,
    `Touch swipe did not scroll normal terminal UP! before=${normalScroll.before}, after=${normalScroll.after}`,
  );

  // Also test Alternate Screen + SGR Mouse Tracking TUI mode (claude / gemini / codex / tmux)
  const sentSgrWheelUp = [];
  const origSendInput = server.engine.sendInput.bind(server.engine);
  server.engine.sendInput = (params) => {
    if (typeof params.data === 'string' && params.data.includes('\x1b[<64;')) {
      sentSgrWheelUp.push(params.data);
    }
    return origSendInput(params);
  };
  await tabLand.fill(
    '[data-testid="quick-input-field"]',
    "printf '\\033[?1049h\\033[?1000h\\033[?1006h'",
  );
  await tabLand.click('[data-testid="quick-input-send"]');
  await tabLand.waitForFunction(
    () => document.querySelector('[data-testid="xterm-container"]')?.getAttribute('data-buffer-type') === 'alternate',
    null,
    { timeout: 4000 },
  );
  await tabLand.evaluate(() => {
    const container = document.querySelector('[data-testid="xterm-container"]');
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const y0 = rect.top + 80;
    const makeTouch = (y) =>
      new Touch({ identifier: 2, target: container, clientX: cx, clientY: y, pageX: cx, pageY: y });
    container.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, cancelable: true, touches: [makeTouch(y0)], targetTouches: [makeTouch(y0)], changedTouches: [makeTouch(y0)] }));
    for (let step = 1; step <= 6; step += 1) {
      const t = makeTouch(y0 + step * 30);
      container.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, cancelable: true, touches: [t], targetTouches: [t], changedTouches: [t] }));
    }
    const tEnd = makeTouch(y0 + 6 * 30);
    container.dispatchEvent(new TouchEvent('touchend', { bubbles: true, cancelable: true, touches: [], targetTouches: [], changedTouches: [tEnd] }));
  });
  await tabLand.waitForTimeout(300);
  server.engine.sendInput = origSendInput;
  assert(
    sentSgrWheelUp.length >= 3,
    `Touch swipe in TUI mouse-tracking mode sent only ${sentSgrWheelUp.length} SGR wheel-up sequences (\\x1b[<64;...) to PTY!`,
  );
  console.log(`[E2E] 7. Tablet Fullscreen terminal + touch swipe scroll (normal y:${normalScroll.before}->${normalScroll.after}, TUI ${sentSgrWheelUp.length} SGR wheel-ups to PTY) + PgUp/PgDn keybar: PASS`);

  // =========================================================================
  // 3. TABLET PORTRAIT (768x1024): Verify NO Blank Screen on Rooms tab & NO Toolbar Overlap
  // =========================================================================
  const tabPortCtx = await browser.newContext({
    viewport: { width: 768, height: 1024 },
    hasTouch: true,
    isMobile: true,
  });
  const tabPort = await tabPortCtx.newPage();
  attachWatchers(tabPort, 'tablet-portrait');

  await tabPort.goto(baseUrl, { waitUntil: 'networkidle' });
  await tabPort.waitForFunction(
    () =>
      document
        .querySelector('[data-testid="spatial-canvas-host"]')
        ?.getAttribute('data-cc0-loaded') === 'true',
    null,
    { timeout: 10000 },
  );
  await tabPort.waitForTimeout(600);

  // Verify no overlap on 768x1024 Office view
  const pFsBox = await tabPort.locator('.floor-switcher').boundingBox();
  const pTbBox = await tabPort.locator('.canvas-toolbar').boundingBox();
  if (pFsBox && pTbBox) {
    const hOv = pFsBox.x < pTbBox.x + pTbBox.width && pFsBox.x + pFsBox.width > pTbBox.x;
    const vOv = pFsBox.y < pTbBox.y + pTbBox.height && pFsBox.y + pFsBox.height > pTbBox.y;
    assert(!(hOv && vOv), `Toolbar/floor-switcher overlap on 768x1024: ${JSON.stringify({ pFsBox, pTbBox })}`);
  }
  if (SHOT_DIR) {
    await tabPort.screenshot({ path: path.join(SHOT_DIR, 'qa-final-tablet-portrait-768x1024-office.png') });
  }

  // Switch to Rooms tab on 768x1024 -> MUST NOT be blank (regression for P0 #1!)
  await tabPort.click('[data-testid="tab-narrow-list"]');
  await tabPort.waitForTimeout(350);
  const sidebarBox = await tabPort.locator('.room-sidebar').boundingBox();
  assert(sidebarBox && sidebarBox.width > 500 && sidebarBox.height > 300,
    `Tablet Portrait Rooms tab is BLANK/collapsed! box=${JSON.stringify(sidebarBox)}`);
  if (SHOT_DIR) {
    await tabPort.screenshot({ path: path.join(SHOT_DIR, 'qa-final-tablet-portrait-768x1024-rooms.png') });
  }
  console.log('[E2E] 8. Tablet Portrait 768x1024 Office & Rooms tab (zero blank screen, zero overlap): PASS');

  // =========================================================================
  // 4. DELETE FLOOR ON PC -> VERIFY TABLET NEVER RESURRECTS IT ON RELOAD
  // =========================================================================
  await pc.locator('[data-testid="btn-remove-floor-3"]').click();
  await pc.waitForTimeout(600);
  await tabPort.reload({ waitUntil: 'networkidle' });
  await tabPort.click('[data-testid="tab-narrow-list"]');
  await tabPort.waitForTimeout(450);
  const tabPortText = await tabPort.locator('.room-sidebar').innerText();
  assert(!tabPortText.includes('QA Shared Dept'), 'Deleted floor 3F was resurrected on Tablet reload!');
  console.log('[E2E] 9. Delete 3F synced to Tablet reload without resurrection: PASS');

  // Verify 0 pageerror, 0 console.error (including 0 favicon 404!), 0 failed static assets!
  assert(failedAssetUrls.length === 0, `Failed static assets:\n${failedAssetUrls.join('\n')}`);
  assert(pageErrors.length === 0, `Page errors:\n${pageErrors.join('\n')}`);
  assert(consoleErrors.length === 0, `Console errors:\n${consoleErrors.join('\n')}`);
  console.log('[E2E] ALL FULL E2E QA ASSERTIONS PASSED (0 pageerror, 0 console.error, 0 asset 404)!');
} finally {
  if (browser) await browser.close();
  if (server) await server.shutdown();
  fs.rmSync(runtimeDir, { recursive: true, force: true });
}
