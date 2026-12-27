import {
  buildSanitizedEnv,
  StreamNormalizer,
  type AdapterCapabilities,
  type AdapterContext,
  type AdapterEvidenceEvent,
  type AdapterExitOutcome,
  type AdapterSessionParser,
  type AgentAdapter,
  type AgentProfileConfig,
  type KnownPromptSpec,
  type LaunchSpec,
} from '@spatial-office/agent-sdk';
import { PROMPT_KINDS, type PromptKind } from '@spatial-office/protocol';
import process from 'node:process';

export const MOCK_ADAPTER_ID = 'mock';
export const MOCK_ADAPTER_VERSION = '0.1.0';

const MOCK_TAG_RE = /^\[MOCK:([A-Z_]+)\]\s*(.*)$/;
const PROGRESS_PCT_RE = /\((\d{1,3})%\)/;
const PROMPT_BODY_RE =
  /^id=(\S+)\s+kind=(\S+)\s+options=(\S*)\s+message="([^"]*)"$/;

function isValidPromptKind(value: string): value is PromptKind {
  return (PROMPT_KINDS as readonly string[]).includes(value);
}

class MockSessionParser implements AdapterSessionParser {
  private readonly normalizer = new StreamNormalizer();
  private taskCounter = 0;

  ingest(chunk: string, ctx: AdapterContext): AdapterEvidenceEvent[] {
    const lines = this.normalizer.ingest(chunk);
    const events: AdapterEvidenceEvent[] = [];
    for (const line of lines) {
      const parsed = this.parseLine(line, ctx);
      if (parsed) {
        events.push(parsed);
      }
    }
    return events;
  }

  flush(ctx: AdapterContext): AdapterEvidenceEvent[] {
    const lines = this.normalizer.flush();
    const events: AdapterEvidenceEvent[] = [];
    for (const line of lines) {
      const parsed = this.parseLine(line, ctx);
      if (parsed) {
        events.push(parsed);
      }
    }
    return events;
  }

  private parseLine(rawLine: string, ctx: AdapterContext): AdapterEvidenceEvent | null {
    const line = rawLine.trim();
    if (!line) return null;

    const match = MOCK_TAG_RE.exec(line);
    if (!match) {
      // Unstructured free text MUST NOT trigger completion, error, or structured approval.
      // Emit conservative activity evidence only.
      return {
        type: 'activity',
        detail: line.slice(0, 128),
        source: `${MOCK_ADAPTER_ID}@${MOCK_ADAPTER_VERSION}:free-text`,
      };
    }

    const tag = match[1] ?? '';
    const body = (match[2] ?? '').trim();
    const source = `${MOCK_ADAPTER_ID}@${MOCK_ADAPTER_VERSION}:${tag}`;

    switch (tag) {
      case 'READY':
        return {
          type: 'ready',
          reason: 'adapter-ready',
          source,
        };

      case 'IDLE':
        return {
          type: 'idle',
          reason: body || 'adapter-idle',
          source,
        };

      case 'TASK_START': {
        this.taskCounter += 1;
        const taskMatch = /^task=(.+)$/.exec(body);
        const taskName = (taskMatch?.[1] ?? (body || 'fixture-task')).trim().slice(0, 128);
        return {
          type: 'task_started',
          taskId: `${ctx.runId}-task-${this.taskCounter}`,
          taskName,
          reason: 'task-started',
          source,
        };
      }

      case 'PROGRESS': {
        const pctMatch = PROGRESS_PCT_RE.exec(body);
        if (pctMatch?.[1]) {
          const pct = Math.min(100, Math.max(0, Number.parseInt(pctMatch[1], 10)));
          return {
            type: 'progress',
            progress: pct,
            detail: body,
            source,
          };
        }
        return {
          type: 'activity',
          detail: body,
          source,
        };
      }

      case 'HEARTBEAT':
        return {
          type: 'heartbeat',
          source,
        };

      case 'PROMPT': {
        const pm = PROMPT_BODY_RE.exec(body);
        if (!pm) {
          // Malformed or unknown prompt format -> manual terminal input only
          return {
            type: 'prompt_detected',
            prompt: {
              id: `${ctx.runId}-unknown-${Date.now()}`,
              kind: 'UNKNOWN',
              message: body.slice(0, 512) || 'Unrecognized prompt',
              options: [],
            },
            reason: 'unknown-prompt',
            source,
          };
        }
        const id = pm[1] ?? 'prompt-unknown';
        const rawKind = pm[2] ?? 'UNKNOWN';
        const kind: PromptKind = isValidPromptKind(rawKind) ? rawKind : 'UNKNOWN';
        const rawOptions = pm[3] ?? '';
        const options =
          kind === 'UNKNOWN' || !rawOptions
            ? []
            : rawOptions
                .split(',')
                .map((s) => s.trim())
                .filter((s) => s.length > 0);
        const message = pm[4] ?? 'Input required';
        return {
          type: 'prompt_detected',
          prompt: {
            id,
            kind,
            message,
            options,
          },
          reason: kind === 'UNKNOWN' ? 'unknown-prompt' : 'known-confirmation',
          source,
        };
      }

      case 'PROMPT_ACCEPTED': {
        const idMatch = /id=(\S+)/.exec(body);
        const optMatch = /option=(\S+)/.exec(body);
        return {
          type: 'prompt_resolved',
          promptId: idMatch?.[1] ?? '',
          option: optMatch?.[1] ?? '',
          accepted: true,
          reason: 'prompt-accepted',
          source,
        };
      }

      case 'PROMPT_REJECTED': {
        const idMatch = /id=(\S+)/.exec(body);
        const optMatch = /option=(\S+)/.exec(body);
        return {
          type: 'prompt_resolved',
          promptId: idMatch?.[1] ?? '',
          option: optMatch?.[1] ?? '',
          accepted: false,
          reason: 'prompt-rejected',
          source,
        };
      }

      case 'DONE':
        return {
          type: 'task_completed',
          reason: body || 'task-completed',
          source,
        };

      case 'ERROR':
        return {
          type: 'task_failed',
          reason: body || 'task-failed',
          source,
        };

      case 'STALL_BEGIN':
        // Do not emit activity for STALL_BEGIN itself; let stall timer measure real silence
        return null;

      case 'SIGNAL':
      case 'BYE':
        return null;

      default:
        return {
          type: 'activity',
          detail: `${tag}: ${body}`.slice(0, 128),
          source,
        };
    }
  }
}

export class MockAdapter implements AgentAdapter {
  readonly id = MOCK_ADAPTER_ID;
  readonly version = MOCK_ADAPTER_VERSION;
  readonly adapterKind = 'fixture' as const;
  readonly capabilities: AdapterCapabilities = {
    structuredEvents: true,
    supportsKnownPrompts: true,
    supportsProgress: true,
    supportsHeartbeat: true,
    interactiveShell: false,
    quietInferenceExpected: false,
  };

  buildLaunchSpec(profile: AgentProfileConfig): LaunchSpec {
    return {
      executable: profile.executable,
      args: [...profile.args],
      cwd: profile.cwd,
      env: buildSanitizedEnv(process.env, profile.envAllowlist, profile.envOverrides),
      cols: profile.cols ?? 100,
      rows: profile.rows ?? 30,
    };
  }

  createSessionParser(): AdapterSessionParser {
    return new MockSessionParser();
  }

  formatApproval(prompt: KnownPromptSpec, option: string): string | null {
    if (prompt.kind === 'UNKNOWN') {
      return null;
    }
    if (prompt.kind === 'CONFIRMATION' || prompt.kind === 'CHOICE') {
      if (!prompt.options.includes(option)) {
        return null;
      }
      return `${option}\r`;
    }
    return null;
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
      if (params.taskCompleted || params.hadTask) {
        return {
          roomStatus: 'DONE',
          taskStatus: 'COMPLETED',
          reason: 'process-exited-0',
        };
      }
      return {
        roomStatus: 'CLOSED',
        taskStatus: 'NONE',
        reason: 'process-exited-0',
      };
    }
    return {
      roomStatus: 'ERROR',
      taskStatus: params.hadTask ? 'FAILED' : 'NONE',
      reason:
        params.exitCode !== null
          ? `process-exited-${params.exitCode}`
          : `process-signal-${params.signal ?? 'unknown'}`,
    };
  }
}

export function createMockAdapter(): MockAdapter {
  return new MockAdapter();
}
