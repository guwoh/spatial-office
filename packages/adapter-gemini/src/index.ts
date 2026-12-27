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

export const GEMINI_ADAPTER_ID = 'gemini';
export const GEMINI_ADAPTER_VERSION = '0.1.0';
export const GEMINI_TESTED_CLI_VERSION = '0.71.1';

/**
 * Verified safe default interactive arguments for Gemini CLI 0.71.x.
 * Explicitly keeps default approval mode (human confirmation required).
 */
export const GEMINI_SAFE_INTERACTIVE_ARGS: readonly string[] = [
  '--approval-mode',
  'default',
];

/**
 * Forbidden flags that would bypass permission prompts or trust checks.
 */
export const GEMINI_FORBIDDEN_FLAGS: readonly ForbiddenFlagRule[] = [
  {
    flag: '-y',
    reason: 'YOLO mode auto-approves actions and violates zero-bypass policy',
  },
  {
    flag: '--yolo',
    reason: 'YOLO mode auto-approves actions and violates zero-bypass policy',
  },
  {
    flag: '--approval-mode',
    disallowedValues: ['yolo', 'auto_edit'],
    reason: 'Auto-approval modes violate manual approval policy',
  },
  {
    flag: '--skip-trust',
    reason: 'Skipping workspace trust checks is disallowed',
  },
  {
    flag: '--accept-raw-output-risk',
    reason: 'Suppressing raw output security warnings is disallowed',
  },
  {
    flag: '--allowed-tools',
    reason: 'Pre-approving tools without confirmation violates manual approval policy',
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

const GEMINI_READY_RE =
  /(?:Gemini CLI|Type your message|Type @ to reference|^\s*>\s*$)/i;
const GEMINI_AUTH_RE =
  /(?:Select Auth Method|Login with Google|Waiting for auth|Please set an Auth method|Get started.*Google|GEMINI_API_KEY.*not set|Authenticate with)/i;
const GEMINI_KNOWN_CONFIRM_RE =
  /^(?:Allow|Approve|Confirm|Apply|Run|Execute|Do you want to proceed)[^?\n]{0,200}\?\s*(?:\[y\/N\]|\[Y\/n\]|\(y\/n\))\s*$/i;
const GEMINI_TRUST_RE =
  /(?:Do you trust (?:this folder|the files in this folder)|Trust folder\?)/i;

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

class GeminiSessionParser implements AdapterSessionParser {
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

    const sourceBase = `${GEMINI_ADAPTER_ID}@${GEMINI_ADAPTER_VERSION}`;

    // 1. Native structured stream-json events (`gemini -p ... -o stream-json`)
    const json = tryParseJsonObject(line);
    if (json && typeof json.type === 'string') {
      return this.parseStructuredEvent(json, ctx, `${sourceBase}:stream-json`);
    }

    // 2. Auth-required screen -> UNKNOWN prompt (manual only, never auto-approved)
    if (GEMINI_AUTH_RE.test(line)) {
      this.promptCounter += 1;
      return [
        {
          type: 'prompt_detected',
          prompt: {
            id: `${ctx.runId}-gemini-auth-${this.promptCounter}`,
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
    if (GEMINI_TRUST_RE.test(line)) {
      this.promptCounter += 1;
      return [
        {
          type: 'prompt_detected',
          prompt: {
            id: `${ctx.runId}-gemini-trust-${this.promptCounter}`,
            kind: 'UNKNOWN',
            message: line.slice(0, 512),
            options: [],
          },
          reason: 'unknown-prompt',
          source: `${sourceBase}:trust`,
        },
      ];
    }

    // 4. Conservative known confirmation prompt (explicit [y/N] or (y/n) line)
    if (GEMINI_KNOWN_CONFIRM_RE.test(line)) {
      this.promptCounter += 1;
      return [
        {
          type: 'prompt_detected',
          prompt: {
            id: `${ctx.runId}-gemini-confirm-${this.promptCounter}`,
            kind: 'CONFIRMATION',
            message: line.slice(0, 512),
            options: ['y', 'n'],
          },
          reason: 'known-confirmation',
          source: `${sourceBase}:confirm`,
        },
      ];
    }

    // 5. Readiness signal (emitted once per run)
    if (!this.readyEmitted && GEMINI_READY_RE.test(line)) {
      this.readyEmitted = true;
      return [
        {
          type: 'ready',
          reason: 'gemini-cli-ready',
          source: `${sourceBase}:ready`,
        },
      ];
    }

    // 6. Ordinary text output -> conservative activity only (never false error/done/prompt)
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
      case 'init': {
        if (!this.readyEmitted) {
          this.readyEmitted = true;
          out.push({
            type: 'ready',
            reason: 'gemini-stream-init',
            source,
          });
        }
        break;
      }

      case 'message': {
        const role = typeof ev.role === 'string' ? ev.role : '';
        if (role === 'user' && !this.activeTask) {
          this.taskCounter += 1;
          this.activeTask = true;
          const content =
            typeof ev.content === 'string' ? ev.content.trim().slice(0, 128) : 'gemini-task';
          out.push({
            type: 'task_started',
            taskId: `${ctx.runId}-task-${this.taskCounter}`,
            taskName: content || 'gemini-task',
            reason: 'gemini-user-prompt',
            source,
          });
        } else {
          if (!this.activeTask && role === 'assistant') {
            this.taskCounter += 1;
            this.activeTask = true;
            out.push({
              type: 'task_started',
              taskId: `${ctx.runId}-task-${this.taskCounter}`,
              taskName: 'gemini-response',
              reason: 'gemini-assistant-message',
              source,
            });
          }
          out.push({
            type: 'activity',
            detail: role ? `message:${role}` : 'message',
            source,
          });
        }
        break;
      }

      case 'tool_use':
      case 'tool_result': {
        const toolName =
          typeof ev.tool_name === 'string'
            ? ev.tool_name
            : typeof ev.name === 'string'
              ? ev.name
              : evType;
        out.push({
          type: 'activity',
          detail: `${evType}:${toolName}`.slice(0, 128),
          source,
        });
        break;
      }

      case 'result': {
        const status = typeof ev.status === 'string' ? ev.status.toLowerCase() : 'success';
        this.activeTask = false;
        if (status === 'error' || status === 'failed') {
          const msg =
            typeof ev.error === 'string'
              ? ev.error
              : typeof ev.message === 'string'
                ? ev.message
                : 'gemini-result-error';
          out.push({
            type: 'task_failed',
            reason: msg.slice(0, 256),
            source,
          });
        } else {
          out.push({
            type: 'task_completed',
            reason: 'gemini-result-success',
            source,
          });
        }
        break;
      }

      case 'error': {
        this.activeTask = false;
        const msg =
          typeof ev.message === 'string'
            ? ev.message
            : typeof ev.error === 'string'
              ? ev.error
              : 'gemini-stream-error';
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

export class GeminiAdapter implements AgentAdapter {
  readonly id = GEMINI_ADAPTER_ID;
  readonly version = GEMINI_ADAPTER_VERSION;
  readonly adapterKind = 'real-cli' as const;
  readonly testedCliVersion = GEMINI_TESTED_CLI_VERSION;
  readonly capabilities: AdapterCapabilities = {
    structuredEvents: true,
    supportsKnownPrompts: true,
    supportsProgress: false,
    supportsHeartbeat: false,
    interactiveShell: true,
    quietInferenceExpected: true,
  };

  buildLaunchSpec(profile: AgentProfileConfig): LaunchSpec {
    assertSafeCliArgs(this.id, profile.args, GEMINI_FORBIDDEN_FLAGS);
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
    return new GeminiSessionParser();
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
          reason: 'gemini-exited-0',
        };
      }
      return {
        roomStatus: 'CLOSED',
        taskStatus: 'NONE',
        reason: 'gemini-exited-0',
      };
    }
    return {
      roomStatus: 'ERROR',
      taskStatus: params.hadTask ? 'FAILED' : 'NONE',
      reason:
        params.exitCode !== null
          ? `gemini-exited-${params.exitCode}`
          : `gemini-signal-${params.signal ?? 'unknown'}`,
    };
  }
}

export function discoverGeminiCli(options?: {
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}): CliBinaryDiscovery {
  return discoverCliBinary('gemini', 'gemini', options);
}

export function createGeminiAdapter(): GeminiAdapter {
  return new GeminiAdapter();
}
