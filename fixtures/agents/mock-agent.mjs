#!/usr/bin/env node
/**
 * Deterministic, time-configurable fixture agent for Spatial Office.
 * Runs as a real OS process inside a PTY without calling any LLM or network.
 *
 * Usage:
 *   node fixtures/agents/mock-agent.mjs --mode <work|prompt|error|idle|done|stall>
 *     [--step-ms <ms>] [--steps <n>] [--task <name>] [--stay-alive]
 */
import process from 'node:process';
import readline from 'node:readline';

function parseArgs(argv) {
  const opts = {
    mode: 'work',
    stepMs: 50,
    steps: 3,
    task: 'fixture-task',
    stayAlive: false,
    promptId: 'prompt-001',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--mode' && argv[i + 1]) {
      opts.mode = argv[++i];
    } else if (arg === '--step-ms' && argv[i + 1]) {
      opts.stepMs = Math.max(0, Number.parseInt(argv[++i], 10) || 50);
    } else if (arg === '--steps' && argv[i + 1]) {
      opts.steps = Math.max(1, Number.parseInt(argv[++i], 10) || 3);
    } else if (arg === '--task' && argv[i + 1]) {
      opts.task = argv[++i];
    } else if (arg === '--prompt-id' && argv[i + 1]) {
      opts.promptId = argv[++i];
    } else if (arg === '--stay-alive') {
      opts.stayAlive = true;
    }
  }
  return opts;
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function emit(tag, message) {
  process.stdout.write(`[MOCK:${tag}] ${message}\r\n`);
}

let shuttingDown = false;
function setupSignalHandlers() {
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      if (shuttingDown) return;
      shuttingDown = true;
      emit('SIGNAL', `received ${sig}, exiting`);
      process.exit(0);
    });
  }
}

async function runWork(opts) {
  emit('READY', `agent ready pid=${process.pid}`);
  emit('TASK_START', `task=${opts.task}`);
  for (let i = 1; i <= opts.steps; i += 1) {
    if (shuttingDown) return;
    await delay(opts.stepMs);
    emit('PROGRESS', `step ${i}/${opts.steps} (${Math.round((i / opts.steps) * 100)}%)`);
  }
  emit('DONE', `task=${opts.task} completed`);
  if (opts.stayAlive) {
    emit('IDLE', 'awaiting next command');
    await waitForStdin(opts);
  }
}

async function runDone(opts) {
  emit('READY', `agent ready pid=${process.pid}`);
  emit('TASK_START', `task=${opts.task}`);
  await delay(opts.stepMs);
  emit('DONE', `task=${opts.task} completed`);
  if (opts.stayAlive) {
    emit('IDLE', 'awaiting next command');
    await waitForStdin(opts);
  }
}

async function runError(opts) {
  emit('READY', `agent ready pid=${process.pid}`);
  emit('TASK_START', `task=${opts.task}`);
  await delay(opts.stepMs);
  emit('ERROR', `task=${opts.task} failed deterministically`);
  process.exit(2);
}

async function runPrompt(opts) {
  const rl = readline.createInterface({
    input: process.stdin,
    terminal: false,
    crlfDelay: Infinity,
  });

  emit('READY', `agent ready pid=${process.pid}`);
  emit('TASK_START', `task=${opts.task}`);
  await delay(opts.stepMs);
  emit(
    'PROMPT',
    `id=${opts.promptId} kind=CONFIRMATION options=yes,no message="Proceed with ${opts.task}?"`,
  );
  process.stdout.write('Proceed? [yes/no]: ');

  const answer = await new Promise((resolve) => {
    let settled = false;
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      if (!settled) {
        settled = true;
        rl.close();
        resolve(trimmed);
      }
    });
    rl.once('close', () => {
      if (!settled) {
        settled = true;
        resolve('');
      }
    });
  });

  if (answer === 'yes' || answer === 'y') {
    emit('PROMPT_ACCEPTED', `id=${opts.promptId} option=${answer}`);
    await delay(opts.stepMs);
    emit('DONE', `task=${opts.task} completed after approval`);
    process.exit(0);
  } else {
    emit('PROMPT_REJECTED', `id=${opts.promptId} option=${answer || 'empty'}`);
    process.exit(3);
  }
}

async function waitForStdin(opts) {
  const rl = readline.createInterface({
    input: process.stdin,
    terminal: false,
    crlfDelay: Infinity,
  });
  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (line === 'exit' || line === 'quit') {
      emit('BYE', 'exiting on command');
      rl.close();
      process.exit(0);
    }
    if (line === 'ping') {
      emit('PONG', `pid=${process.pid}`);
    } else if (line.length > 0) {
      emit('ECHO', `${opts.task}: ${line}`);
    }
  }
}

async function runIdle(opts) {
  emit('READY', `agent ready pid=${process.pid}`);
  emit('IDLE', 'waiting for commands');
  await waitForStdin(opts);
}

async function runStall(opts) {
  emit('READY', `agent ready pid=${process.pid}`);
  emit('TASK_START', `task=${opts.task}`);
  await delay(opts.stepMs);
  emit('STALL_BEGIN', 'entering silent wait until signal or input');
  await waitForStdin(opts);
}

async function main() {
  setupSignalHandlers();
  const opts = parseArgs(process.argv.slice(2));
  switch (opts.mode) {
    case 'work':
      await runWork(opts);
      break;
    case 'done':
      await runDone(opts);
      break;
    case 'error':
      await runError(opts);
      break;
    case 'prompt':
      await runPrompt(opts);
      break;
    case 'idle':
      await runIdle(opts);
      break;
    case 'stall':
      await runStall(opts);
      break;
    default:
      emit('ERROR', `unknown mode: ${opts.mode}`);
      process.exit(64);
  }
}

main().catch((err) => {
  process.stderr.write(`[MOCK:FATAL] ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
