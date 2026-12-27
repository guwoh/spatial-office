import type { PromptKind } from '@spatial-office/protocol';

export interface AdapterCapabilities {
  structuredEvents: boolean;
  supportsKnownPrompts: boolean;
  supportsProgress: boolean;
  supportsHeartbeat: boolean;
  interactiveShell: boolean;
  quietInferenceExpected: boolean;
}

export interface AgentProfileConfig {
  profileId: string;
  adapter: string;
  executable: string;
  args: string[];
  cwd: string;
  envAllowlist?: string[];
  envOverrides?: Record<string, string>;
  timeoutMs?: number;
  cols?: number;
  rows?: number;
}

export interface LaunchSpec {
  executable: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  cols: number;
  rows: number;
}

export interface AdapterContext {
  roomId: string;
  runId: string;
  nowIso: () => string;
}

export interface KnownPromptSpec {
  id: string;
  kind: PromptKind;
  message: string;
  options: string[];
}

export type AdapterEvidenceEvent =
  | {
      type: 'ready';
      reason: string;
      source: string;
    }
  | {
      type: 'idle';
      reason: string;
      source: string;
    }
  | {
      type: 'task_started';
      taskId: string;
      taskName: string;
      reason: string;
      source: string;
    }
  | {
      type: 'progress';
      progress: number;
      detail?: string;
      source: string;
    }
  | {
      type: 'activity';
      detail?: string;
      source: string;
    }
  | {
      type: 'heartbeat';
      source: string;
    }
  | {
      type: 'prompt_detected';
      prompt: KnownPromptSpec;
      reason: string;
      source: string;
    }
  | {
      type: 'prompt_resolved';
      promptId: string;
      option: string;
      accepted: boolean;
      reason: string;
      source: string;
    }
  | {
      type: 'task_completed';
      reason: string;
      source: string;
    }
  | {
      type: 'task_failed';
      reason: string;
      source: string;
    };

export interface AdapterExitOutcome {
  roomStatus: 'DONE' | 'ERROR' | 'CLOSED';
  taskStatus: 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'INTERRUPTED' | 'NONE';
  reason: string;
}

export type AdapterKind = 'fixture' | 'shell' | 'real-cli';

export interface AgentAdapter {
  readonly id: string;
  readonly version: string;
  readonly adapterKind?: AdapterKind;
  readonly testedCliVersion?: string;
  readonly capabilities: AdapterCapabilities;

  buildLaunchSpec(profile: AgentProfileConfig): LaunchSpec;
  createSessionParser(): AdapterSessionParser;
  formatApproval(prompt: KnownPromptSpec, option: string): string | null;
  classifyExit(params: {
    exitCode: number | null;
    signal: number | null;
    operatorStopped: boolean;
    taskCompleted: boolean;
    hadTask: boolean;
  }): AdapterExitOutcome;
}

export interface AdapterSessionParser {
  ingest(chunk: string, ctx: AdapterContext): AdapterEvidenceEvent[];
  flush(ctx: AdapterContext): AdapterEvidenceEvent[];
}
