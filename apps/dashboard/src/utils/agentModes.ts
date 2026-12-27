import type {
  DynamicAdapterId,
  ServerCapabilities,
} from '@spatial-office/protocol';

export interface AgentModeOption {
  id: string;
  label: string;
  flags: string[];
}

const GEMINI_MODES: AgentModeOption[] = [
  { id: 'default', label: 'Default', flags: [] },
  { id: 'plan', label: 'Plan Only (--approval-mode plan)', flags: ['--approval-mode', 'plan'] },
  { id: 'worktree', label: 'Git Worktree (-w)', flags: ['-w'] },
  { id: 'sandbox', label: 'Sandbox (-s)', flags: ['-s'] },
];

const CLAUDE_MODES: AgentModeOption[] = [
  { id: 'default', label: 'Default', flags: [] },
  { id: 'plan', label: 'Plan Only (--permission-mode plan)', flags: ['--permission-mode', 'plan'] },
  { id: 'manual', label: 'Manual (--permission-mode manual)', flags: ['--permission-mode', 'manual'] },
];

const WINDOWS_SHELL_MODES: AgentModeOption[] = [
  { id: 'default', label: 'PowerShell (Default)', flags: [] },
  { id: 'cmd', label: 'Command Prompt (cmd.exe)', flags: ['--cmd'] },
];

const POSIX_SHELL_MODES: AgentModeOption[] = [
  { id: 'default', label: 'Interactive Terminal (Bash colors)', flags: [] },
  { id: 'tmux', label: 'Persistent Terminal (tmux — survives restart)', flags: ['--tmux'] },
];

export function getModesForAdapter(
  adapter: string,
  capabilities?: ServerCapabilities | null,
): AgentModeOption[] {
  if (adapter === 'gemini') return GEMINI_MODES;
  if (adapter === 'claude') return CLAUDE_MODES;
  if (adapter === 'shell') {
    if (capabilities?.isWindows) {
      return WINDOWS_SHELL_MODES;
    }
    if (capabilities && !capabilities.supportsTmux) {
      return [POSIX_SHELL_MODES[0]!];
    }
    return POSIX_SHELL_MODES;
  }
  return [];
}

export function adapterSupportsResume(adapter: string): boolean {
  return adapter === 'gemini' || adapter === 'claude';
}

/**
 * Build real CLI flags for the selected adapter & startup mode.
 * Never injects synthetic/fake chat prompts — only genuine CLI flags.
 */
export function buildAgentStartupArgs(params: {
  adapter: DynamicAdapterId | string;
  mode: string;
  resumeLast: boolean;
  task?: string;
  capabilities?: ServerCapabilities | null;
}): string[] | undefined {
  const { adapter, mode, resumeLast, capabilities } = params;
  const trimmedTask = (params.task ?? '').trim();
  const modes = getModesForAdapter(adapter, capabilities);
  const selected = modes.find((m) => m.id === mode);
  const args: string[] = selected ? [...selected.flags] : [];

  if (adapter === 'gemini') {
    if (resumeLast) {
      args.push('--resume', 'latest');
    }
    if (trimmedTask) {
      args.push('-i', trimmedTask);
    }
    return args.length > 0 ? args : undefined;
  }

  if (adapter === 'claude') {
    if (resumeLast) {
      args.push('--continue');
    }
    if (trimmedTask) {
      args.push('-p', trimmedTask);
    }
    return args.length > 0 ? args : undefined;
  }

  if (adapter === 'shell') {
    return args.length > 0 ? args : undefined;
  }

  return undefined;
}

/** Infer startup mode ID and resume flag from persisted launchArgs on RoomState. */
export function inferModeAndResumeFromArgs(
  adapter: string,
  launchArgs?: string[],
  capabilities?: ServerCapabilities | null,
): { mode: string; resumeLast: boolean } {
  const args = launchArgs ?? [];
  const modes = getModesForAdapter(adapter, capabilities);
  let mode = 'default';
  for (const m of modes) {
    if (m.flags.length === 0) continue;
    const allMatch = m.flags.every((flag, i) => {
      const idx = args.indexOf(flag);
      if (idx === -1) return false;
      if (i === 0) return true;
      return args[idx - 1] === m.flags[i - 1];
    });
    if (allMatch) {
      mode = m.id;
      break;
    }
  }
  const resumeLast =
    args.includes('--continue') ||
    (args.includes('--resume') && args.includes('latest'));
  return { mode, resumeLast };
}

/** Format a human-readable CLI preview string. */
export function formatAgentCommandPreview(
  adapter: string,
  mode: string,
  resumeLast: boolean,
  task?: string,
  capabilities?: ServerCapabilities | null,
): string {
  if (adapter === 'shell') {
    if (capabilities?.isWindows) {
      return mode === 'cmd' ? 'cmd.exe' : 'powershell -NoLogo';
    }
    return mode === 'tmux'
      ? 'tmux new-session -A -s so-<room>'
      : 'bash -i (colored interactive terminal)';
  }
  const args =
    buildAgentStartupArgs({ adapter, mode, resumeLast, task, capabilities }) ?? [];
  const quoted = args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a));
  return quoted.length > 0 ? `${adapter} ${quoted.join(' ')}` : adapter;
}
