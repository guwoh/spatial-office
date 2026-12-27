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

export const CLAUDE_ADAPTER_ID = 'claude';
export const CLAUDE_ADAPTER_VERSION = '0.1.0';
export const CLAUDE_TESTED_CLI_VERSION = '2.1.336';

/**
 * Verified safe default interactive arguments for Claude Code 2.1.x.
 * Keeps default permission checks active and avoids Chrome/session side effects.
 */
export const CLAUDE_SAFE_INTERACTIVE_ARGS: readonly string[] = [
  '--permission-mode',
  'default',
  '--no-chrome',
  '--no-session-persistence',
];

/**
 * Forbidden flags that bypass Claude Code permission checks.
 */
export const CLAUDE_FORBIDDEN_FLAGS: readonly ForbiddenFlagRule[] = [
  {
    flag: '--dangerously-skip-permissions',
    reason: 'Skipping permission checks violates zero-bypass policy',
  },
  {
    flag: '--allow-dangerously-skip-permissions',
    reason: 'Enabling permission bypass violates zero-bypass policy',
  },
  {
    flag: '--permission-mode',
    disallowedValues: ['bypassPermissions', 'dontAsk', 'auto', 'acceptEdits'],
    reason: 'Auto-approve or bypass permission modes violate manual approval policy',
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

const CLAUDE_READY_RE = /(?:Claude Code|Welcome to Claude|Try "|^\s*[❯>]\s*$)/i;
const CLAUDE_AUTH_RE =
  /(?:Select login method|Sign in to Claude|Anthropic Console|Not logged in|Please run `claude login`|CLAUDE_CODE_OAUTH_TOKEN)/i;
const CLAUDE_TRUST_RE =
  /(?:Do you trust the files in this folder\?|Is this a project you created or one you trust\?)/i;
const CLAUDE_KNOWN_CONFIRM_RE =
  /^(?:Allow|Approve|Confirm|Do you want to (?:proceed|run|edit|create|execute))[^?\n]{0,200}\?\s*(?:\[y\/N\]|\[Y\/n\]|\(y\/n\))\s*$/i;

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

class ClaudeSessionParser implements AdapterSessionParser {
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

    const sourceBase = `${CLAUDE_ADAPTER_ID}@${CLAUDE_ADAPTER_VERSION}`;

    // 1. Native structured stream-json events (`claude --print --output-format stream-json`)
    const json = tryParseJsonObject(line);
    if (json && typeof json.type === 'string') {
      return this.parseStructuredEvent(json, ctx, `${sourceBase}:stream-json`);
    }

    // 2. Auth / login screen -> UNKNOWN prompt (never auto-approved)
    if (CLAUDE_AUTH_RE.test(line)) {
      this.promptCounter += 1;
      return [
        {
          type: 'prompt_detected',
          prompt: {
            id: `${ctx.runId}-claude-auth-${this.promptCounter}`,
            kind: 'UNKNOWN',
            message: line.slice(0, 512),
            options: [],
          },
          reason: 'auth-required',
          source: `${sourceBase}:auth`,
        },
      ];
    }

    // 3. Workspace trust dialog -> UNKNOWN prompt (manual terminal only)
    if (CLAUDE_TRUST_RE.test(line)) {
      this.promptCounter += 1;
      return [
        {
          type: 'prompt_detected',
          prompt: {
            id: `${ctx.runId}-claude-trust-${this.promptCounter}`,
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
    if (CLAUDE_KNOWN_CONFIRM_RE.test(line)) {
      this.promptCounter += 1;
      return [
        {
          type: 'prompt_detected',
          prompt: {
            id: `${ctx.runId}-claude-confirm-${this.promptCounter}`,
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
    if (!this.readyEmitted && CLAUDE_READY_RE.test(line)) {
      this.readyEmitted = true;
      return [
        {
          type: 'ready',
          reason: 'claude-cli-ready',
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
    const subtype = typeof ev.subtype === 'string' ? ev.subtype : '';

    switch (evType) {
      case 'system': {
        if (subtype === 'init' && !this.readyEmitted) {
          this.readyEmitted = true;
          out.push({
            type: 'ready',
            reason: 'claude-stream-init',
            source,
          });
        } else {
          out.push({
            type: 'activity',
            detail: subtype ? `system:${subtype}` : 'system',
            source,
          });
        }
        break;
      }

      case 'user': {
        if (!this.activeTask) {
          this.taskCounter += 1;
          this.activeTask = true;
          out.push({
            type: 'task_started',
            taskId: `${ctx.runId}-task-${this.taskCounter}`,
            taskName: 'claude-task',
            reason: 'claude-user-turn',
            source,
          });
        }
        break;
      }

      case 'assistant': {
        if (!this.activeTask) {
          this.taskCounter += 1;
          this.activeTask = true;
          out.push({
            type: 'task_started',
            taskId: `${ctx.runId}-task-${this.taskCounter}`,
            taskName: 'claude-response',
            reason: 'claude-assistant-turn',
            source,
          });
        }
        out.push({
          type: 'activity',
          detail: 'assistant-message',
          source,
        });
        break;
      }

      case 'result': {
        const isError =
          ev.is_error === true || subtype === 'error' || subtype === 'error_during_execution';
        this.activeTask = false;
        if (isError) {
          const msg =
            typeof ev.result === 'string'
              ? ev.result
              : typeof ev.error === 'string'
                ? ev.error
                : 'claude-result-error';
          out.push({
            type: 'task_failed',
            reason: msg.slice(0, 256),
            source,
          });
        } else {
          out.push({
            type: 'task_completed',
            reason: 'claude-result-success',
            source,
          });
        }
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

export class ClaudeAdapter implements AgentAdapter {
  readonly id = CLAUDE_ADAPTER_ID;
  readonly version = CLAUDE_ADAPTER_VERSION;
  readonly adapterKind = 'real-cli' as const;
  readonly testedCliVersion = CLAUDE_TESTED_CLI_VERSION;
  readonly capabilities: AdapterCapabilities = {
    structuredEvents: true,
    supportsKnownPrompts: true,
    supportsProgress: false,
    supportsHeartbeat: false,
    interactiveShell: true,
    quietInferenceExpected: true,
  };

  buildLaunchSpec(profile: AgentProfileConfig): LaunchSpec {
    assertSafeCliArgs(this.id, profile.args, CLAUDE_FORBIDDEN_FLAGS);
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
    return new ClaudeSessionParser();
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
          reason: 'claude-exited-0',
        };
      }
      return {
        roomStatus: 'CLOSED',
        taskStatus: 'NONE',
        reason: 'claude-exited-0',
      };
    }
    return {
      roomStatus: 'ERROR',
      taskStatus: params.hadTask ? 'FAILED' : 'NONE',
      reason:
        params.exitCode !== null
          ? `claude-exited-${params.exitCode}`
          : `claude-signal-${params.signal ?? 'unknown'}`,
    };
  }
}

export function discoverClaudeCli(options?: {
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}): CliBinaryDiscovery {
  return discoverCliBinary('claude', 'claude', options);
}

export function createClaudeAdapter(): ClaudeAdapter {
  return new ClaudeAdapter();
}
