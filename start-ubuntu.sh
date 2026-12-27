#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "[Spatial Office] Node.js 22+ is required (e.g. via nvm: nvm install 22)."
  exit 1
fi

NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "[Spatial Office] Detected Node.js v${NODE_MAJOR}. Node.js 22+ is required (for built-in node:sqlite)."
  exit 1
fi

if [ ! -d "node_modules" ]; then
  echo "[Spatial Office] Installing dependencies (first run)..."
  npm install
fi

if [ ! -f "apps/engine/dist/main.js" ] || [ ! -f "apps/dashboard/dist/index.html" ]; then
  echo "[Spatial Office] Building engine and dashboard..."
  npm run build
fi

echo "[Spatial Office] Starting on http://127.0.0.1:47831 ..."
npm start
