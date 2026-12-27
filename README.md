# Spatial Office — Isometric 3D Terminal & AI CLI Workspace

[![Node >= 22.5](https://img.shields.io/badge/node-%3E%3D22.5.0-339933)](#prerequisites)
[![Platforms](https://img.shields.io/badge/platforms-Ubuntu%20%7C%20Windows-2563eb)](#platform-support--verification-status)
[![Status](https://img.shields.io/badge/release-v0.1%20preview-d97706)](#tests-limitations--non-goals)

[Tiếng Việt (README.vi.md)](README.vi.md)

Manage multiple local terminals and AI coding CLIs (`Claude Code`, `Gemini CLI`, `Codex CLI`, `Bash`, `tmux`, `PowerShell`, `CMD`) inside a live, stacked 3D isometric building — directly from your browser on desktop or touch tablet, with zero cloud backend and zero LLM control-plane token burn.

Instead of hunting through a dozen unnamed terminal tabs, each project becomes a floor (`1F`, `2F`, `3F`...) and each running process becomes an animated workstation that pulses red the moment a CLI waits for your confirmation (`WAITING_INPUT`).

---

## Demo

Captured from `spatial-office` `v0.1` (`npm run start:demo`, Chromium headless, 2026-12-27) with real local PTY sessions and 25 Kenney CC0 3D isometric furniture sprites:

![Spatial Office v0.1 desktop view showing a 2-floor 3D isometric building with Interactive Terminal, Build Worker, pulsing red Approval Gate alert, and Web App floor](docs/media/spatial-office-v0.1-desktop.png)

<details>
<summary>Tablet portrait layout (768×1024 touch UI)</summary>

![Spatial Office v0.1 tablet portrait view with touch switcher, floor pills, and 2-floor 3D building](docs/media/spatial-office-v0.1-tablet.png)

</details>

---

## Prerequisites

- **Node.js `>= 22.5.0`** (required for built-in `node:sqlite`; Node 18 and 20 will fail on startup).
- **Optional AI CLIs** (detected automatically if present in `PATH`): `claude`, `gemini`, `codex`.
- **Ubuntu / Linux (optional):** `sudo apt install tmux` to enable persistent `tmux` terminal rooms that survive engine restarts.
- **Windows 10/11:** Prebuilt `node-pty` binaries work with standard Node 22 LTS; if npm falls back to compiling native addons, install [Visual Studio Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/) (*Desktop development with C++*).

---

## Quick Start

### 1. Clone, install, and build

```bash
git clone https://github.com/guwoh/spatial-office.git
cd spatial-office
npm install
npm run build
```

### 2. Start the local server

Start in **demo mode** (spawns 3 sample rooms: Interactive Terminal, Build Worker, and Approval Gate so you can see every state immediately):

```bash
npm run start:demo
```

Or start in **workspace mode** (clean Auto-Resume mode for daily work):

```bash
npm start
```

**Expected output:**

```text
Spatial Office ready (loopback-only, OS: linux)
Open in browser: http://127.0.0.1:47831
PID: 12345 | Engine: engine-a1b2c3d4 | Demo rooms: 3 fixture rooms active
Stop cleanly with Ctrl+C or `npm run stop`.
```

Open **http://127.0.0.1:47831** in your browser.

### One-command platform helpers

- **Windows (PowerShell / File Explorer):** double-click [`start-windows.bat`](start-windows.bat) or run `.\start-windows.bat`.
- **Ubuntu / Linux:** run `chmod +x start-ubuntu.sh && ./start-ubuntu.sh`.

---

## Features & Usage

| Capability | What it does |
|---|---|
| **Stacked 3D Multi-Floor Building** | Group rooms by project floor (`1F`, `2F`, `3F`...), add floors with `+ Add Floor`, rename inline (`✎`), move rooms across floors via **Edit**, and switch **`3D CC0` ↔ `Vector`** rendering. Multiple floors can share the same working directory with distinct floor keys. |
| **Live Terminal & AI CLI Modes** | Real `xterm.js` PTY sessions with 16-color output, resizable sidebar/drawer panes, real CLI startup flags (`--permission-mode`, `--approval-mode`, `--continue`, `--resume latest`), and **Apply & Restart**. |
| **Waiting-Input Alerts** | Deterministic output parsing highlights rooms needing confirmation in pulsing red on the floor list, building billboard, and workstation. |
| **SQLite v3 State & PC ↔ Tablet Sync** | Floors, room metadata, and `Auto-Resume: ON/OFF` persist in `runtime/engine.sqlite`. Restarting the engine resumes only rooms that were running before shutdown (manual stops stay stopped) and syncs floors automatically across PC and tablet browsers. |
| **Tablet Touch UX** | 1-finger pan, 2-finger pinch-to-zoom, collapsible sidebar (`☰`), fullscreen terminal toggle (`⛶ Full` / `⤢ Split`), and a touch CLI keybar (`Esc`, `Tab`, `Ctrl+C`, `Ctrl+D`, `Clear`, arrows, `Enter`). |

### Everyday server commands

```bash
npm start              # Launch on http://127.0.0.1:47831 with Auto-Resume
npm run start:demo     # Launch with 3 interactive demo rooms
npm run status         # Print running status, PID, URL, and active room count
npm run stop           # Stop the owned server cleanly (SIGTERM on Linux, taskkill /T /F on Windows)
```

### Configuration (Environment Variables)

All settings are optional; defaults work out of the box on `127.0.0.1:47831`.

| Variable | Default | Description |
|---|---|---|
| `SO_PORT` | `47831` | Loopback HTTP/WebSocket port (`0` binds an ephemeral port). |
| `SO_HOST` | `127.0.0.1` | Loopback bind address (`127.0.0.1`, `localhost`, or `::1` only). |
| `SO_ALLOWED_ROOTS` | `runtime/workspaces`, repo root, `$HOME`, `Documents`, `Projects` | Additional allowed workspace directories (`;` separated on Windows, `:` on Linux). |
| `SO_ALLOWED_ORIGINS` | *(empty)* | Comma-separated extra trusted browser origins (required for Tailscale HTTPS access). |
| `SO_RUNTIME_DIR` | `./runtime` | Directory holding `engine.sqlite`, `server.pid.json`, and default demo workspaces. |
| `SO_AUTH_TOKEN` | *(random per boot)* | Optional fixed session token; by default a fresh cryptographic token is generated on every boot. |

### Optional: Secure Tablet Access over Tailscale

Spatial Office refuses to bind to public network interfaces by design. To use it from an iPad or Android tablet on your private Tailscale tailnet:

```bash
tailscale serve --bg --https=8443 http://127.0.0.1:47831
```

Then launch Spatial Office allowing your tailnet origin:

```bash
# Ubuntu / Linux
SO_ALLOWED_ORIGINS="https://<your-host>.tailxxxx.ts.net:8443" npm start
```

```powershell
# Windows PowerShell
$env:SO_ALLOWED_ORIGINS="https://<your-host>.tailxxxx.ts.net:8443"
npm start
```

---

## Architecture

```mermaid
flowchart LR
  UI["Browser / Tablet UI\nReact + PixiJS 3D CC0 + xterm.js"]
  GW["Loopback Gateway\n127.0.0.1:47831 · HTTP + WS (spatial-office.v1)\nCookie Auth + Origin/Host Guard"]
  ENG["Engine Core\nRoom State Machine · WorkspaceService\nSQLite v3 (rooms, floors, settings)"]
  PTY["node-pty Process Manager\nLinux PGID/SID · Windows taskkill /T /F"]
  OS["Local Shells & AI CLIs\nBash / tmux · PowerShell / CMD\nclaude · gemini · codex"]

  UI <-->|"REST + WebSocket"| GW
  GW <--> ENG
  ENG <--> PTY
  PTY <--> OS
```

### Repository layout

- [`packages/protocol`](packages/protocol) — TypeBox schemas and Ajv validators for rooms, workspaces, capabilities, and WebSocket messages.
- [`packages/agent-sdk`](packages/agent-sdk) & `packages/adapter-*` — Cross-platform executable discovery (`PATH` + Windows `PATHEXT`), output stream normalizer, and adapters for `shell`, `claude`, `gemini`, `codex`, and `mock`.
- [`apps/engine`](apps/engine) — Loopback HTTP/WebSocket gateway, `node-pty` lifecycle manager, `WorkspaceService` (`/api/workspaces`, `/api/capabilities`), and SQLite v3 persistence.
- [`apps/dashboard`](apps/dashboard) — Single-screen Vite + React + PixiJS 8 + `xterm.js` dashboard and 25 CC0 3D sprites.
- [`scripts/launch`](scripts/launch) & [`scripts/stop`](scripts/stop) — Cross-platform `start`, `status`, and `stop` CLIs.

---

## Tests, Limitations & Non-Goals

### Platform support & verification status

| Platform | Shell modes | Verification status (`v0.1`, 2026-12-27) |
|---|---|---|
| **Ubuntu / Linux** | Colored `bash -i`, persistent `tmux` | **Verified end-to-end** on Node `v22.22.3` (Vitest + Playwright Chromium). |
| **Windows 10/11** | `pwsh.exe` / `powershell.exe`, `cmd.exe` | **Implemented & unit-tested** (`PATHEXT` `.cmd`/`.exe` discovery, `pathToFileURL`, `taskkill /T /F`); not yet end-to-end smoke-tested on a physical Windows machine. |

### Running the test suites

```bash
npm run build && npm run typecheck
npm run test:vitest
npm run qa:e2e
```

Verified on Ubuntu Linux (`Node v22.22.3`, commit `c9d57a7`):
- `npm run build && npm run typecheck`: **PASS**
- Vitest core/integration suites (`packages`, `apps`, `pty-smoke`, `engine-p1`, `gateway-p2`, `scheduler-ops-p5`, `qa-supervisor-regressions`): **18/18 files · 74/74 tests PASS** *(note: `tests/integration/cli-adapters-p4.test.ts` probes any real `gemini`/`claude`/`codex` binaries installed in your host `PATH`)*.
- `npm run qa:e2e` (Playwright + Chromium on isolated port `47915`): **PASS** (25/25 CC0 sprites HTTP 200, `0 pageerror`, `0 console.error`, multi-floor duplicate-cwd, PC ↔ Tablet sync, 1-finger pan + 2-finger pinch-to-zoom, fullscreen terminal, and delete-floor sync).

### Known limitations & non-goals

- **Single-user local tool:** Strictly binds to loopback (`127.0.0.1` / `::1`). It is **not** a multi-tenant cloud IDE and should never be exposed directly to the public internet without a private tunnel such as Tailscale Serve.
- **No built-in LLM orchestrator:** The control plane does not call LLM APIs or spend tokens; it only launches and observes the local CLI tools you already installed.
- **Windows `tmux`:** Persistent `tmux` mode is available on Linux/macOS only; on Windows, rooms run native PowerShell or CMD sessions.
- **Preview stability (`v0.1`):** Database schema and internal APIs may evolve before `v1.0`.

---

## License & Credits

- **Source code:** No open-source license file has been added to this repository yet (all rights reserved until a license is selected).
- **3D isometric furniture sprites:** **Kenney Furniture Kit** — [CC0 1.0 Universal (Public Domain)](apps/dashboard/public/assets/cc0/CREDITS-CC0.md).
