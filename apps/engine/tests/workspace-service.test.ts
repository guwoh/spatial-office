import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveExecutableInPath } from '@spatial-office/agent-sdk';
import { WorkspaceService } from '../src/workspaces/workspace-service.js';

describe('Standalone WorkspaceService & Cross-Platform Windows/POSIX Resolution', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      const d = dirs.pop()!;
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('lists allowed roots and immediate non-hidden subdirectories while skipping node_modules', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'so-ws-'));
    dirs.push(root);
    fs.mkdirSync(path.join(root, 'alpha-project'));
    fs.mkdirSync(path.join(root, '.hidden-dir'));
    fs.mkdirSync(path.join(root, 'node_modules'));

    const svc = new WorkspaceService({
      allowedRoots: [root],
      defaultWorkspaceRoot: root,
    });
    const list = svc.listWorkspaces();
    const names = list.map((w) => w.name);

    expect(names).toContain(path.basename(root));
    expect(names).toContain('alpha-project');
    expect(names).not.toContain('.hidden-dir');
    expect(names).not.toContain('node_modules');

    const caps = svc.getCapabilities();
    expect(caps.defaultAdapter).toBe('shell');
    expect(caps.installedAdapters).toContain('shell');
    expect(caps.installedAdapters).toContain('mock');
    expect(caps.allowedRoots).toContain(path.resolve(root));
  });

  it('resolves Windows .cmd and .exe binaries via PATHEXT on win32', () => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'so-winbin-'));
    dirs.push(binDir);
    const claudeCmd = path.join(binDir, 'claude.cmd');
    const pwshExe = path.join(binDir, 'pwsh.EXE');
    fs.writeFileSync(claudeCmd, '@echo off\r\necho claude 1.0\r\n', 'utf8');
    fs.writeFileSync(pwshExe, 'stub', 'utf8');

    const foundClaude = resolveExecutableInPath(
      'claude',
      binDir,
      'win32',
      '.COM;.EXE;.BAT;.CMD',
    );
    const foundPwsh = resolveExecutableInPath(
      'pwsh',
      binDir,
      'win32',
      '.COM;.EXE;.BAT;.CMD',
    );

    expect(foundClaude?.toLowerCase().endsWith('claude.cmd')).toBe(true);
    expect(foundPwsh?.toLowerCase().endsWith('pwsh.exe')).toBe(true);
  });
});
