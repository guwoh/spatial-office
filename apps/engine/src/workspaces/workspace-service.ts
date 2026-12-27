import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { resolveExecutableInPath } from '@spatial-office/agent-sdk';
import type {
  DynamicAdapterId,
  ServerCapabilities,
  WorkspaceEntry,
} from '@spatial-office/protocol';

const SKIP_DIR_NAMES = new Set([
  'node_modules',
  'appdata',
  '$recycle.bin',
  'system volume information',
  '__pycache__',
  'library',
]);

export interface WorkspaceServiceOptions {
  allowedRoots: string[];
  defaultWorkspaceRoot: string;
}

/**
 * Cross-platform workspace & capability discovery (Windows + Linux/macOS).
 * Zero external ecosystem dependencies.
 */
export class WorkspaceService {
  readonly allowedRoots: string[];
  readonly defaultWorkspaceRoot: string;

  constructor(options: WorkspaceServiceOptions) {
    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const raw of options.allowedRoots) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const resolved = path.resolve(trimmed);
      const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(resolved);
    }
    this.allowedRoots = deduped;
    this.defaultWorkspaceRoot = path.resolve(options.defaultWorkspaceRoot);
  }

  listWorkspaces(): WorkspaceEntry[] {
    const out: WorkspaceEntry[] = [];
    const seen = new Set<string>();
    const addEntry = (dirPath: string, customName?: string) => {
      const resolved = path.resolve(dirPath);
      const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      if (seen.has(key)) return;
      let exists = false;
      try {
        exists = fs.existsSync(resolved) && fs.statSync(resolved).isDirectory();
      } catch {
        exists = false;
      }
      if (!exists) return;
      seen.add(key);
      out.push({
        name: customName ?? (path.basename(resolved) || resolved),
        path: resolved,
        exists: true,
      });
    };

    // Always include configured allowed roots first
    for (const root of this.allowedRoots) {
      addEntry(root);
    }

    // Also include top-level non-hidden project folders under allowed roots (up to 40 entries)
    for (const root of this.allowedRoots) {
      if (out.length >= 40) break;
      try {
        const entries = fs.readdirSync(root, { withFileTypes: true });
        for (const entry of entries) {
          if (out.length >= 40) break;
          if (!entry.isDirectory()) continue;
          if (entry.name.startsWith('.')) continue;
          if (SKIP_DIR_NAMES.has(entry.name.toLowerCase())) continue;
          addEntry(path.join(root, entry.name));
        }
      } catch {
        // Ignore unreadable directories
      }
    }

    return out;
  }

  getCapabilities(): ServerCapabilities {
    const isWindows = process.platform === 'win32';
    const supportsTmux = !isWindows && resolveExecutableInPath('tmux') !== null;

    const installedAdapters: DynamicAdapterId[] = ['shell'];
    for (const cli of ['claude', 'gemini', 'codex'] as const) {
      if (resolveExecutableInPath(cli) !== null) {
        installedAdapters.push(cli);
      }
    }
    installedAdapters.push('mock');

    return {
      platform: process.platform,
      isWindows,
      supportsTmux,
      defaultAdapter: 'shell',
      installedAdapters,
      defaultWorkspaceRoot: this.defaultWorkspaceRoot,
      allowedRoots: [...this.allowedRoots],
    };
  }
}

/**
 * Resolve default cross-platform allowed workspace roots for standalone usage.
 */
export function resolveDefaultAllowedRoots(
  workspaceRoot: string,
  projectRoot: string,
): string[] {
  const roots: string[] = [workspaceRoot, projectRoot];

  const envRoots = (process.env.SO_ALLOWED_ROOTS ?? process.env.SAS_ALLOWED_ROOTS ?? '')
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const r of envRoots) {
    roots.push(r);
  }

  const home = os.homedir();
  if (home && fs.existsSync(home)) {
    roots.push(home);
    for (const sub of ['Projects', 'projects', 'Documents', 'Desktop', 'workspace', 'dev']) {
      const candidate = path.join(home, sub);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
          roots.push(candidate);
        }
      } catch {
        // ignore
      }
    }
  }

  return roots;
}
