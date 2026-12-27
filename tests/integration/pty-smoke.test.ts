import { afterEach, describe, expect, it } from 'vitest';
import * as pty from 'node-pty';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const MOCK_AGENT = path.join(ROOT, 'fixtures/agents/mock-agent.mjs');

const activePtys = new Set<pty.IPty>();

function spawnManaged(
  file: string,
  args: string[],
  options: pty.IPtyForkOptions,
): pty.IPty {
  const term = pty.spawn(file, args, options);
  activePtys.add(term);
  term.onExit(() => {
    activePtys.delete(term);
  });
  return term;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidGone(pid: number, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 30));
  }
  return !isPidAlive(pid);
}

afterEach(async () => {
  for (const term of Array.from(activePtys)) {
    try {
      term.kill('SIGTERM');
    } catch {
      // already exited
    }
    activePtys.delete(term);
  }
});

describe('P0 real node-pty smoke & fixture agent', () => {
  it('spawns a real local shell via node-pty, writes input, reads output, resizes, and exits cleanly', async () => {
    const shell = '/bin/sh';
    const term = spawnManaged(shell, [], {
      name: 'xterm-256color',
      cols: 80,
      rows: 24,
      cwd: ROOT,
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        TERM: 'xterm-256color',
        HOME: process.env.HOME ?? ROOT,
      },
    });

    const pid = term.pid;
    expect(pid).toBeGreaterThan(0);

    let output = '';
    const token = `PTY_SMOKE_OK_${Date.now()}`;
    let sentCommand = false;
    let sentExit = false;

    const exitPromise = new Promise<{ exitCode: number; signal?: number }>(
      (resolve) => {
        term.onExit((e) => resolve(e));
      },
    );

    term.onData((chunk) => {
      output += chunk;
      if (!sentExit && output.includes(token)) {
        sentExit = true;
        term.write('exit 0\r');
      }
    });

    // Resize PTY and send real shell command
    term.resize(100, 30);
    if (!sentCommand) {
      sentCommand = true;
      term.write(`printf '${token}\\n'\r`);
    }

    const exitResult = await Promise.race([
      exitPromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`Shell PTY timed out. Output:\n${output}`)), 8000),
      ),
    ]);

    expect(output).toContain(token);
    expect(exitResult.exitCode).toBe(0);
    expect(await waitForPidGone(pid)).toBe(true);
  });

  it('runs fixture mock-agent in work mode to completion inside real PTY', async () => {
    const term = spawnManaged(
      process.execPath,
      [MOCK_AGENT, '--mode', 'work', '--step-ms', '20', '--steps', '2', '--task', 'p0-work'],
      {
        name: 'xterm-256color',
        cols: 80,
        rows: 24,
        cwd: ROOT,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', TERM: 'xterm-256color' },
      },
    );

    const pid = term.pid;
    let output = '';
    term.onData((chunk) => {
      output += chunk;
    });

    const exitResult = await new Promise<{ exitCode: number; signal?: number }>(
      (resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`Fixture work timed out. Output:\n${output}`)),
          8000,
        );
        term.onExit((e) => {
          clearTimeout(timer);
          resolve(e);
        });
      },
    );

    expect(exitResult.exitCode).toBe(0);
    expect(output).toContain('[MOCK:READY]');
    expect(output).toContain('[MOCK:TASK_START] task=p0-work');
    expect(output).toContain('[MOCK:PROGRESS] step 2/2 (100%)');
    expect(output).toContain('[MOCK:DONE] task=p0-work completed');
    expect(await waitForPidGone(pid)).toBe(true);
  });

  it('runs fixture mock-agent in prompt mode, accepts yes via PTY stdin, and exits 0', async () => {
    const term = spawnManaged(
      process.execPath,
      [MOCK_AGENT, '--mode', 'prompt', '--step-ms', '20', '--task', 'p0-prompt'],
      {
        name: 'xterm-256color',
        cols: 80,
        rows: 24,
        cwd: ROOT,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', TERM: 'xterm-256color' },
      },
    );

    let output = '';
    let responded = false;
    term.onData((chunk) => {
      output += chunk;
      if (!responded && output.includes('Proceed? [yes/no]:')) {
        responded = true;
        term.write('yes\r');
      }
    });

    const exitResult = await new Promise<{ exitCode: number; signal?: number }>(
      (resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`Fixture prompt timed out. Output:\n${output}`)),
          8000,
        );
        term.onExit((e) => {
          clearTimeout(timer);
          resolve(e);
        });
      },
    );

    expect(responded).toBe(true);
    expect(exitResult.exitCode).toBe(0);
    expect(output).toContain('[MOCK:PROMPT]');
    expect(output).toContain('[MOCK:PROMPT_ACCEPTED]');
    expect(output).toContain('[MOCK:DONE]');
  });

  it('runs fixture mock-agent in error mode and observes deterministic non-zero exit', async () => {
    const term = spawnManaged(
      process.execPath,
      [MOCK_AGENT, '--mode', 'error', '--step-ms', '10', '--task', 'p0-err'],
      {
        name: 'xterm-256color',
        cols: 80,
        rows: 24,
        cwd: ROOT,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', TERM: 'xterm-256color' },
      },
    );

    let output = '';
    term.onData((chunk) => {
      output += chunk;
    });

    const exitResult = await new Promise<{ exitCode: number; signal?: number }>(
      (resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`Fixture error timed out. Output:\n${output}`)),
          8000,
        );
        term.onExit((e) => {
          clearTimeout(timer);
          resolve(e);
        });
      },
    );

    expect(exitResult.exitCode).toBe(2);
    expect(output).toContain('[MOCK:ERROR]');
  });

  it('runs fixture mock-agent in idle and stall modes and cleans up cleanly on stop', async () => {
    const idleTerm = spawnManaged(
      process.execPath,
      [MOCK_AGENT, '--mode', 'idle', '--task', 'p0-idle'],
      {
        name: 'xterm-256color',
        cols: 80,
        rows: 24,
        cwd: ROOT,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', TERM: 'xterm-256color' },
      },
    );

    let idleOutput = '';
    let sentPing = false;
    let sentExit = false;
    idleTerm.onData((chunk) => {
      idleOutput += chunk;
      if (!sentPing && idleOutput.includes('[MOCK:IDLE]')) {
        sentPing = true;
        idleTerm.write('ping\r');
      } else if (!sentExit && idleOutput.includes('[MOCK:PONG]')) {
        sentExit = true;
        idleTerm.write('exit\r');
      }
    });

    const idleExit = await new Promise<{ exitCode: number; signal?: number }>(
      (resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`Fixture idle timed out. Output:\n${idleOutput}`)),
          8000,
        );
        idleTerm.onExit((e) => {
          clearTimeout(timer);
          resolve(e);
        });
      },
    );

    expect(idleExit.exitCode).toBe(0);
    expect(idleOutput).toContain('[MOCK:PONG]');

    // Stall mode: enters silent wait, stopped cleanly via SIGTERM
    const stallTerm = spawnManaged(
      process.execPath,
      [MOCK_AGENT, '--mode', 'stall', '--step-ms', '10', '--task', 'p0-stall'],
      {
        name: 'xterm-256color',
        cols: 80,
        rows: 24,
        cwd: ROOT,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', TERM: 'xterm-256color' },
      },
    );
    const stallPid = stallTerm.pid;
    let stallOutput = '';
    let killed = false;

    const stallExitPromise = new Promise<{ exitCode: number; signal?: number }>(
      (resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`Fixture stall timed out. Output:\n${stallOutput}`)),
          8000,
        );
        stallTerm.onExit((e) => {
          clearTimeout(timer);
          resolve(e);
        });
      },
    );

    stallTerm.onData((chunk) => {
      stallOutput += chunk;
      if (!killed && stallOutput.includes('[MOCK:STALL_BEGIN]')) {
        killed = true;
        stallTerm.kill('SIGTERM');
      }
    });

    await stallExitPromise;
    expect(killed).toBe(true);
    expect(await waitForPidGone(stallPid)).toBe(true);
  });
});
