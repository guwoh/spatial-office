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
import process from 'node:process';

export const SHELL_ADAPTER_ID = 'shell';
export const SHELL_ADAPTER_VERSION = '0.1.0';

class ShellSessionParser implements AdapterSessionParser {
  private readonly normalizer = new StreamNormalizer();
  private sawOutput = false;

  ingest(chunk: string, _ctx: AdapterContext): AdapterEvidenceEvent[] {
    if (!chunk) return [];
    const lines = this.normalizer.ingest(chunk);
    const events: AdapterEvidenceEvent[] = [];

    if (!this.sawOutput) {
      this.sawOutput = true;
      events.push({
        type: 'ready',
        reason: 'shell-ready',
        source: `${SHELL_ADAPTER_ID}@${SHELL_ADAPTER_VERSION}`,
      });
    } else if (lines.length > 0 || chunk.trim().length > 0) {
      events.push({
        type: 'activity',
        detail: lines[lines.length - 1]?.slice(0, 128),
        source: `${SHELL_ADAPTER_ID}@${SHELL_ADAPTER_VERSION}`,
      });
    }

    return events;
  }

  flush(_ctx: AdapterContext): AdapterEvidenceEvent[] {
    this.normalizer.flush();
    return [];
  }
}

export class ShellAdapter implements AgentAdapter {
  readonly id = SHELL_ADAPTER_ID;
  readonly version = SHELL_ADAPTER_VERSION;
  readonly adapterKind = 'shell' as const;
  readonly capabilities: AdapterCapabilities = {
    structuredEvents: false,
    supportsKnownPrompts: false,
    supportsProgress: false,
    supportsHeartbeat: false,
    interactiveShell: true,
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
    return new ShellSessionParser();
  }

  formatApproval(_prompt: KnownPromptSpec, _option: string): string | null {
    // Interactive shell never supports structured auto-formatted approval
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
        taskStatus: params.hadTask ? 'CANCELLED' : 'NONE',
        reason: 'operator-stopped',
      };
    }
    if (params.exitCode === 0) {
      return {
        roomStatus: 'CLOSED',
        taskStatus: params.taskCompleted ? 'COMPLETED' : 'NONE',
        reason: 'shell-exited-0',
      };
    }
    return {
      roomStatus: 'ERROR',
      taskStatus: params.hadTask ? 'FAILED' : 'NONE',
      reason:
        params.exitCode !== null
          ? `shell-exited-${params.exitCode}`
          : `shell-signal-${params.signal ?? 'unknown'}`,
    };
  }
}

export function createShellAdapter(): ShellAdapter {
  return new ShellAdapter();
}
