import chokidar, { type FSWatcher } from 'chokidar';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const IGNORED_DIR_SEGMENTS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'runtime',
  'artifacts',
  '.cache',
  'coverage',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  'target',
  '.next',
  '.nuxt',
  'out',
]);

function isBroadSystemRoot(dir: string): boolean {
  const home = os.homedir();
  if (!home) return false;
  const resolvedHome = fs.existsSync(home) ? fs.realpathSync(home) : path.resolve(home);
  const docs = path.join(resolvedHome, 'Documents');
  const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  return norm(dir) === norm(resolvedHome) || norm(dir) === norm(docs);
}

export interface WorkspaceWatcherOptions {
  debounceMs?: number;
  onFilesChanged: (count: number, paths: string[]) => void;
  onError?: (err: unknown) => void;
}

export function shouldIgnoreWorkspacePath(
  rootDir: string,
  candidatePath: string,
): boolean {
  const rel = path.relative(rootDir, candidatePath);
  if (!rel || rel === '.') return false;
  if (rel.startsWith('..') || path.isAbsolute(rel)) return true;
  const segments = rel.split(path.sep);
  for (const seg of segments) {
    if (IGNORED_DIR_SEGMENTS.has(seg)) return true;
    if (seg.endsWith('.log') || seg.endsWith('.tmp')) return true;
  }
  return false;
}

/**
 * Scoped, debounced workspace filesystem watcher using chokidar.
 * Ignores .git, node_modules, build/dist/runtime/log dirs, and refuses symlink escapes.
 */
export class WorkspaceWatcher {
  private readonly rootDir: string;
  private readonly debounceMs: number;
  private readonly onFilesChanged: (count: number, paths: string[]) => void;
  private readonly onError?: (err: unknown) => void;
  private watcher: FSWatcher | null = null;
  private pendingPaths = new Set<string>();
  private debounceTimer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(workspaceDir: string, options: WorkspaceWatcherOptions) {
    this.rootDir = fs.existsSync(workspaceDir)
      ? fs.realpathSync(workspaceDir)
      : path.resolve(workspaceDir);
    this.debounceMs = options.debounceMs ?? 150;
    this.onFilesChanged = options.onFilesChanged;
    this.onError = options.onError;
  }

  start(): Promise<void> {
    if (this.watcher || this.closed) return Promise.resolve();
    if (isBroadSystemRoot(this.rootDir)) {
      return Promise.resolve();
    }

    return new Promise((resolve) => {
      let resolved = false;
      const done = () => {
        if (!resolved) {
          resolved = true;
          resolve();
        }
      };

      const watcher = chokidar.watch(this.rootDir, {
        ignoreInitial: true,
        followSymlinks: false,
        depth: 3,
        ignored: (candidate: string) =>
          shouldIgnoreWorkspacePath(this.rootDir, candidate),
      });

      const handleEvent = (filePath: string) => {
        if (this.closed) return;
        if (shouldIgnoreWorkspacePath(this.rootDir, filePath)) return;
        this.pendingPaths.add(filePath);
        if (this.debounceTimer) {
          clearTimeout(this.debounceTimer);
        }
        this.debounceTimer = setTimeout(() => {
          this.debounceTimer = null;
          if (this.closed || this.pendingPaths.size === 0) return;
          const batch = Array.from(this.pendingPaths);
          this.pendingPaths.clear();
          this.onFilesChanged(batch.length, batch);
        }, this.debounceMs);
      };

      watcher.on('add', handleEvent);
      watcher.on('change', handleEvent);
      watcher.on('unlink', handleEvent);
      watcher.on('ready', done);
      watcher.on('error', (err) => {
        this.onError?.(err);
        done();
      });

      this.watcher = watcher;
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.pendingPaths.clear();
    if (this.watcher) {
      const w = this.watcher;
      this.watcher = null;
      await w.close();
    }
  }
}
