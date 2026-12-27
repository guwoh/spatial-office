import {
  assertSafeCliArgs,
  buildSanitizedEnv,
  discoverCliBinary,
  StreamNormalizer,
  type AdapterCapabilities,
  type AdapterContext,
  type AdapterEvidenceEvent,
  type AdapterExitOutcome,
  type AdapterSessionParser,
  type AgentAdapter,
  type AgentProfileConfig,
  type CliBinaryDiscovery,
  type ForbiddenFlagRule,
  type KnownPromptSpec,
  type LaunchSpec,
} from '@spatial-office/agent-sdk';
import process from 'node:process';

export const CODEX_ADAPTER_ID = 'codex';
export const CODEX_ADAPTER_VERSION = '0.1.0';
export const CODEX_TESTED_CLI_VERSION = '0.166.0';

/**
 * Verified safe default interactive arguments for Codex CLI 0.166.x.
 * Inline terminal mode (no alt-screen), no shared background daemon,
 * read-only sandbox by default, and on-request human approval.
 */
export const CODEX_SAFE_INTERACTIVE_ARGS: readonly string[] = [
  '--no-alt-screen',
  '--no-daemon',
  '-s',
  'read-only',
  '-a',
  'on-request',
];

/**
 * Forbidden flags that bypass Codex approvals or sandbox isolation.
 */
export const CODEX_FORBIDDEN_FLAGS: readonly ForbiddenFlagRule[] = [
  {
    flag: '--dangerously-bypass-approvals-and-sandbox',
    reason: 'Bypassing approvals and sandbox violates zero-bypass policy',
  },
  {
    flag: '--dangerously-bypass-hook-trust',
    reason: 'Bypassing hook trust checks is disallowed',
  },
  {
    flag: '--approve-for-me',
    reason: 'Automatic approval routing violates manual approval policy',
  },
  {
    flag: '-a',
    disallowedValues: ['never'],
    reason: 'Disabling user approval prompts violates manual approval policy',
  },
  {
    flag: '--ask-for-approval',
    disallowedValues: ['never'],
    reason: 'Disabling user approval prompts violates manual approval policy',
  },
  {
    flag: '-s',
    disallowedValues: ['danger-full-access'],
    reason: 'Unrestricted danger-full-access sandbox is disallowed',
  },
  {
    flag: '--sandbox',
    disallowedValues: ['danger-full-access'],
    reason: 'Unrestricted danger-full-access sandbox is disallowed',
  },
];

const DEFAULT_ENV_ALLOWLIST = [
  'PATH',
  'HOME',
  'USER',
  'LANG',
  'LC_ALL',
  'TERM',
  'NO_COLOR',
] as const;

const CODEX_READY_RE = /(?:OpenAI Codex|codex-cli|^\s*[›>]\s*$)/i;
const CODEX_AUTH_RE =
  /(?:Sign in with ChatGPT|Sign in to OpenAI|Run `codex login`|OPENAI_API_KEY.*not set|Not logged in)/i;
const CODEX_TRUST_RE =
  /(?:Do you trust (?:this directory|the contents of this directory)|Trust this workspace\?)/i;
const CODEX_KNOWN_CONFIRM_RE =
  /^(?:Approve|Allow|Confirm|Run command|Apply patch)[^?\n]{0,200}\?\s*(?:\[y\/N\]|\[Y\/n\]|\(y\/n\))\s*$/i;

const ALLOWED_CONFIRM_OPTIONS = new Set(['y', 'n', 'yes', 'no']);

function tryParseJsonObject(line: string): Record<string, unknown> | null {
  if (!line.startsWith('{') || !line.endsWith('}')) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(line);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

class CodexSessionParser implements AdapterSessionParser {
  private readonly normalizer = new StreamNormalizer();
  private readyEmitted = false;
  private taskCounter = 0;
  private promptCounter = 0;
  private activeTask = false;

  ingest(chunk: string, ctx: AdapterContext): AdapterEvidenceEvent[] {
    if (!chunk) return [];
    const lines = this.normalizer.ingest(chunk);
    const events: AdapterEvidenceEvent[] = [];
    for (const line of lines) {
      events.push(...this.parseLine(line, ctx));
    }
    return events;
  }

  flush(ctx: AdapterContext): AdapterEvidenceEvent[] {
    const lines = this.normalizer.flush();
    const events: AdapterEvidenceEvent[] = [];
    for (const line of lines) {
      events.push(...this.parseLine(line, ctx));
    }
    return events;
  }

  private parseLine(rawLine: string, ctx: AdapterContext): AdapterEvidenceEvent[] {
    const line = rawLine.trim();
    if (!line) return [];

    const sourceBase = `${CODEX_ADAPTER_ID}@${CODEX_ADAPTER_VERSION}`;

    // 1. Native structured JSONL events (`codex exec --json`)
    const json = tryParseJsonObject(line);
    if (json && typeof json.type === 'string') {
      return this.parseStructuredEvent(json, ctx, `${sourceBase}:exec-json`);
    }

    // 2. Auth screen -> UNKNOWN prompt (never auto-approved)
    if (CODEX_AUTH_RE.test(line)) {
      this.promptCounter += 1;
      return [
        {
          type: 'prompt_detected',
          prompt: {
            id: `${ctx.runId}-codex-auth-${this.promptCounter}`,
            kind: 'UNKNOWN',
            message: line.slice(0, 512),
            options: [],
          },
          reason: 'auth-required',
          source: `${sourceBase}:auth`,
        },
      ];
    }

    // 3. Trust prompt -> UNKNOWN prompt (manual terminal only)
    if (CODEX_TRUST_RE.test(line)) {
      this.promptCounter += 1;
      return [
        {
          type: 'prompt_detected',
          prompt: {
            id: `${ctx.runId}-codex-trust-${this.promptCounter}`,
            kind: 'UNKNOWN',
            message: line.slice(0, 512),
            options: [],
          },
          reason: 'unknown-prompt',
          source: `${sourceBase}:trust`,
        },
      ];
    }

    // 4. Conservative known confirmation prompt
    if (CODEX_KNOWN_CONFIRM_RE.test(line)) {
      this.promptCounter += 1;
      return [
        {
          type: 'prompt_detected',
          prompt: {
            id: `${ctx.runId}-codex-confirm-${this.promptCounter}`,
            kind: 'CONFIRMATION',
            message: line.slice(0, 512),
            options: ['y', 'n'],
          },
          reason: 'known-confirmation',
          source: `${sourceBase}:confirm`,
        },
      ];
    }

    // 5. Readiness signal
    if (!this.readyEmitted && CODEX_READY_RE.test(line)) {
      this.readyEmitted = true;
      return [
        {
          type: 'ready',
          reason: 'codex-cli-ready',
          source: `${sourceBase}:ready`,
        },
      ];
    }

    // 6. Ordinary text -> conservative activity only
    return [
      {
        type: 'activity',
        detail: line.slice(0, 128),
        source: `${sourceBase}:output`,
      },
    ];
  }

  private parseStructuredEvent(
    ev: Record<string, unknown>,
    ctx: AdapterContext,
    source: string,
  ): AdapterEvidenceEvent[] {
    const out: AdapterEvidenceEvent[] = [];
    const evType = String(ev.type);

    switch (evType) {
      case 'thread.started': {
        if (!this.readyEmitted) {
          this.readyEmitted = true;
          out.push({
            type: 'ready',
            reason: 'codex-thread-started',
            source,
          });
        }
        break;
      }

      case 'turn.started': {
        if (!this.activeTask) {
          this.taskCounter += 1;
          this.activeTask = true;
          out.push({
            type: 'task_started',
            taskId: `${ctx.runId}-turn-${this.taskCounter}`,
            taskName: 'codex-turn',
            reason: 'codex-turn-started',
            source,
          });
        }
        break;
      }

      case 'item.started':
      case 'item.updated':
      case 'item.completed': {
        out.push({
          type: 'activity',
          detail: evType,
          source,
        });
        break;
      }

      case 'turn.completed': {
        this.activeTask = false;
        out.push({
          type: 'task_completed',
          reason: 'codex-turn-completed',
          source,
        });
        break;
      }

      case 'turn.failed':
      case 'error': {
        this.activeTask = false;
        const msg =
          typeof ev.message === 'string'
            ? ev.message
            : typeof ev.error === 'string'
              ? ev.error
              : 'codex-turn-failed';
        out.push({
          type: 'task_failed',
          reason: msg.slice(0, 256),
          source,
        });
        break;
      }

      default:
        out.push({
          type: 'activity',
          detail: `event:${evType}`.slice(0, 128),
          source,
        });
        break;
    }

    return out;
  }
}

export class CodexAdapter implements AgentAdapter {
  readonly id = CODEX_ADAPTER_ID;
  readonly version = CODEX_ADAPTER_VERSION;
  readonly adapterKind = 'real-cli' as const;
  readonly testedCliVersion = CODEX_TESTED_CLI_VERSION;
  readonly capabilities: AdapterCapabilities = {
    structuredEvents: true,
    supportsKnownPrompts: true,
    supportsProgress: false,
    supportsHeartbeat: false,
    interactiveShell: true,
    quietInferenceExpected: true,
  };

  buildLaunchSpec(profile: AgentProfileConfig): LaunchSpec {
    assertSafeCliArgs(this.id, profile.args, CODEX_FORBIDDEN_FLAGS);
    return {
      executable: profile.executable,
      args: [...profile.args],
      cwd: profile.cwd,
      env: buildSanitizedEnv(
        process.env,
        profile.envAllowlist ?? DEFAULT_ENV_ALLOWLIST,
        profile.envOverrides,
      ),
      cols: profile.cols ?? 120,
      rows: profile.rows ?? 36,
    };
  }

  createSessionParser(): AdapterSessionParser {
    return new CodexSessionParser();
  }

  formatApproval(prompt: KnownPromptSpec, option: string): string | null {
    if (prompt.kind !== 'CONFIRMATION') {
      return null;
    }
    if (!prompt.options.includes(option)) {
      return null;
    }
    if (!ALLOWED_CONFIRM_OPTIONS.has(option.toLowerCase())) {
      return null;
    }
    return `${option}\r`;
  }

  classifyExit(params: {
    exitCode: number | null;
    signal: number | null;
    operatorStopped: boolean;
    taskCompleted: boolean;
    hadTask: boolean;
  }): AdapterExitOutcome {
    if (params.operatorStopped) {
      return {
        roomStatus: 'CLOSED',
        taskStatus: params.taskCompleted
          ? 'COMPLETED'
          : params.hadTask
            ? 'CANCELLED'
            : 'NONE',
        reason: 'operator-stopped',
      };
    }
    if (params.exitCode === 0) {
      if (params.taskCompleted) {
        return {
          roomStatus: 'DONE',
          taskStatus: 'COMPLETED',
          reason: 'codex-exited-0',
        };
      }
      return {
        roomStatus: 'CLOSED',
        taskStatus: 'NONE',
        reason: 'codex-exited-0',
      };
    }
    return {
      roomStatus: 'ERROR',
      taskStatus: params.hadTask ? 'FAILED' : 'NONE',
      reason:
        params.exitCode !== null
          ? `codex-exited-${params.exitCode}`
          : `codex-signal-${params.signal ?? 'unknown'}`,
    };
  }
}

export function discoverCodexCli(options?: {
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}): CliBinaryDiscovery {
  return discoverCliBinary('codex', 'codex', options);
}

export function createCodexAdapter(): CodexAdapter {
  return new CodexAdapter();
}
