# Spatial Office — Isometric 3D Terminal & AI Workspace

A standalone, local-first, multi-floor **3D isometric office** for managing real terminals and AI CLI agents (`Claude Code`, `Gemini CLI`, `Codex CLI`, `PowerShell`, `CMD`, `Bash`, `tmux`) from your PC or tablet.

- **100% Standalone**: Zero external accounts, zero cloud backend, zero LLM control-plane token burn.
- **Cross-Platform**: Runs natively on **Ubuntu / Linux** (`Bash` colors + `tmux` persistent sessions) and **Windows 10/11** (`PowerShell` / `pwsh` + `Command Prompt`).
- **3D CC0 Isometric Building**: Stacked multi-floor view with Kenney CC0 3D furniture sprites (`3D CC0` ↔ `Vector` toggle), animated mascots, AI brand logos, idle mini-game, and pulsing red `WAITING_INPUT` alerts.
- **SQLite Persistence & PC ↔ Tablet Sync**: Floors, room layout, and `Auto-Resume` state survive restarts and stay synced across desktop and touch tablets (pinch-to-zoom, 1-finger pan, fullscreen terminal, touch CLI keybar).

---

## Requirements

- **Node.js 22.5+** (uses built-in `node:sqlite` — Node 18/20 will not work).
- **Windows only**: If `node-pty` needs to compile on your machine, install [Visual Studio Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/) ("Desktop development with C++") or use Node 22 LTS where prebuilt binaries are available.
- **Ubuntu/Linux only (optional)**: `sudo apt install tmux` if you want persistent `tmux` terminal rooms that survive restarts.

---

## Quick Start

### Ubuntu / Linux

```bash
git clone https://github.com/guwoh/spatial-office.git spatial-office
cd spatial-office
npm install
npm run build
npm start            # Real workspace mode (with Auto-Resume)
# or: npm run start:demo   # Launch with 3 interactive demo rooms
```

Or simply run the 1-command helper:

```bash
chmod +x start-ubuntu.sh
./start-ubuntu.sh
```

Then open **http://127.0.0.1:47831** in your browser.

### Windows (PowerShell / CMD)

```powershell
git clone https://github.com/guwoh/spatial-office.git spatial-office
cd spatial-office
npm install
npm run build
npm start            # Opens on http://127.0.0.1:47831 (PowerShell & CMD ready)
# or: npm run start:demo
```

Or double-click **`start-windows.bat`** — it verifies Node 22+, installs & builds on the first run, opens your browser automatically, and starts the local server.

---

## Managing the Server

| Command | Description |
|---|---|
| `npm start` | Start on `http://127.0.0.1:47831` and auto-resume rooms that were running before shutdown |
| `npm run start:demo` | Start with 3 interactive demo rooms (Terminal, Build Worker, Approval Gate) |
| `npm run status` | Check running PID, URL, and room counts |
| `npm run stop` | Gracefully stop the owned server process (`SIGTERM` on Linux, `taskkill /T /F` on Windows) |
| `npm run test:vitest` | Run unit & integration regression test suites |
| `npm run qa:e2e` | Run Playwright E2E + Desktop/Tablet visual QA on an isolated port |

---

## Configuration (Environment Variables)

| Variable | Default | Purpose |
|---|---|---|
| `SO_PORT` | `47831` | Loopback port (use `0` for an ephemeral port) |
| `SO_ALLOWED_ROOTS` | `$HOME`, `Documents`, `Projects`, `runtime/workspaces` | Extra allowed workspace directories (`;` separated on Windows, `:` on Linux) |
| `SO_ALLOWED_ORIGINS` | *(empty)* | Extra trusted browser origins (e.g. `https://my-pc.tailxxxx.ts.net:8443` for Tailscale tablet access) |
| `SO_RUNTIME_DIR` | `./runtime` | Directory for SQLite database and PID file |

---

## Remote Access from Tablet (Optional, via Tailscale)

Spatial Office binds strictly to `127.0.0.1` for security. To access it securely from an iPad/Android tablet over your private Tailscale network:

```bash
tailscale serve --bg --https=8443 http://127.0.0.1:47831
```

Then start Spatial Office with your Tailscale origin allowed:

```bash
# Ubuntu / Linux
SO_ALLOWED_ORIGINS="https://<your-machine>.tailxxxx.ts.net:8443" npm start
```

```powershell
# Windows PowerShell
$env:SO_ALLOWED_ORIGINS="https://<your-machine>.tailxxxx.ts.net:8443"
npm start
```

---

## Credits

- 3D isometric furniture sprites: **Kenney Furniture Kit (CC0 1.0 Public Domain)** — see `apps/dashboard/public/assets/cc0/CREDITS-CC0.md`.
