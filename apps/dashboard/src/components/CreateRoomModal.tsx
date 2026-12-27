import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  DYNAMIC_ADAPTER_IDS,
  type DynamicAdapterId,
  type RoomState,
  type ServerCapabilities,
  type WorkspaceEntry,
} from '@spatial-office/protocol';
import { createRoom, fetchWorkspaces } from '../api/hubApi';
import {
  adapterSupportsResume,
  buildAgentStartupArgs,
  formatAgentCommandPreview,
  getModesForAdapter,
} from '../utils/agentModes';

import type { FloorGroup } from '../utils/floors';

interface CreateRoomModalProps {
  isOpen: boolean;
  initialFloorKey?: string | null;
  initialCwd?: string | null;
  floors?: FloorGroup[];
  capabilities?: ServerCapabilities | null;
  onClose: () => void;
  onCreated: (room: RoomState) => void;
}

function getAdapterLabel(
  id: DynamicAdapterId,
  capabilities?: ServerCapabilities | null,
): string {
  const isWin = capabilities?.isWindows ?? false;
  switch (id) {
    case 'shell':
      return isWin
        ? 'terminal — PowerShell / Command Prompt (CMD)'
        : 'terminal — Interactive Terminal (Bash / tmux)';
    case 'claude':
      return 'claude — Claude Code CLI';
    case 'gemini':
      return 'gemini — Gemini CLI';
    case 'codex':
      return 'codex — Codex CLI';
    case 'mock':
      return 'mock — Demo Fixture Agent';
  }
}

export function CreateRoomModal({
  isOpen,
  initialFloorKey,
  initialCwd,
  floors = [],
  capabilities = null,
  onClose,
  onCreated,
}: CreateRoomModalProps) {
  const [name, setName] = useState('');
  const [adapter, setAdapter] = useState<DynamicAdapterId>('shell');
  const [startupMode, setStartupMode] = useState('default');
  const [targetFloorKey, setTargetFloorKey] = useState<string>('');
  const [cwd, setCwd] = useState('');
  const [task, setTask] = useState('');
  const [autoStart, setAutoStart] = useState(true);
  const [resumeLast, setResumeLast] = useState(false);
  const [workspaces, setWorkspaces] = useState<WorkspaceEntry[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const floorsRef = useRef<FloorGroup[]>(floors);
  floorsRef.current = floors;
  const wasOpenRef = useRef(false);

  useLayoutEffect(() => {
    const justOpened = isOpen && !wasOpenRef.current;
    wasOpenRef.current = isOpen;
    if (!justOpened) return;

    setError(null);
    const currentFloors = floorsRef.current;
    const matchedFloor = initialFloorKey
      ? currentFloors.find((f) => f.key === initialFloorKey)
      : initialCwd
        ? currentFloors.find(
            (f) => f.cwd === initialCwd.trim() || f.key === initialCwd.trim(),
          )
        : undefined;
    // If opened from Building View (no initialFloorKey/initialCwd), default to Auto ('')
    // so choosing a 2F workspace places the room on 2F instead of forcing 1F!
    setTargetFloorKey(matchedFloor?.key ?? '');

    const rawDesiredCwd = initialCwd?.trim() || matchedFloor?.cwd?.trim() || '';
    const isRealPath = rawDesiredCwd.length > 0 && rawDesiredCwd !== 'default';
    if (isRealPath) {
      setCwd(rawDesiredCwd);
    }
  }, [isOpen, initialFloorKey, initialCwd]);

  useEffect(() => {
    if (!isOpen) return;
    const currentFloors = floorsRef.current;
    const matchedFloor = initialFloorKey
      ? currentFloors.find((f) => f.key === initialFloorKey)
      : initialCwd
        ? currentFloors.find(
            (f) => f.cwd === initialCwd.trim() || f.key === initialCwd.trim(),
          )
        : undefined;
    const rawDesiredCwd = initialCwd?.trim() || matchedFloor?.cwd?.trim() || '';
    const isRealPath = rawDesiredCwd.length > 0 && rawDesiredCwd !== 'default';

    let cancelled = false;
    void fetchWorkspaces()
      .then((list) => {
        if (cancelled) return;
        setWorkspaces(list);
        if (!isRealPath) {
          setCwd((prev) => {
            if (prev.trim().length > 0 && prev.trim() !== 'default') return prev;
            const firstExisting = list.find((w) => w.exists);
            return firstExisting?.path ?? '';
          });
        }
      })
      .catch(() => {
        // Non-fatal: user can type workspace path manually
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, initialFloorKey, initialCwd]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = name.trim();
    const trimmedCwd = cwd.trim();
    if (!trimmedName) {
      setError('Room name is required.');
      return;
    }
    if (!trimmedCwd) {
      setError('Workspace path is required.');
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const trimmedTask = task.trim();
      const args = buildAgentStartupArgs({
        adapter,
        mode: startupMode,
        resumeLast,
        task: trimmedTask,
        capabilities,
      });

      const res = await createRoom({
        name: trimmedName,
        adapter,
        cwd: trimmedCwd,
        ...(targetFloorKey ? { floorKey: targetFloorKey } : {}),
        ...(trimmedTask ? { task: trimmedTask } : {}),
        ...(args ? { args } : {}),
        autoStart,
      });
      if (!res.ok || !res.room) {
        setError(res.message || 'Failed to create room.');
        return;
      }
      setName('');
      setTask('');
      onCreated(res.room);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create room.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="modal-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="create-room-title"
        data-testid="create-room-modal"
      >
        <div className="modal-header">
          <h2 id="create-room-title">Create Dynamic Room</h2>
          <button
            type="button"
            className="drawer-close-btn"
            onClick={onClose}
            aria-label="Close create room modal"
            data-testid="btn-close-create-modal"
          >
            ×
          </button>
        </div>

        <form className="modal-form" onSubmit={handleSubmit}>
          <label className="form-field">
            <span>Room Name</span>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Dev Terminal or Claude Worker"
              maxLength={128}
              required
              autoFocus
              data-testid="create-room-name"
            />
          </label>

          <label className="form-field">
            <span>Adapter</span>
            <select
              value={adapter}
              onChange={(e) => {
                setAdapter(e.target.value as DynamicAdapterId);
                setStartupMode('default');
              }}
              data-testid="create-room-adapter"
            >
              {DYNAMIC_ADAPTER_IDS.map((id) => (
                <option key={id} value={id}>
                  {getAdapterLabel(id, capabilities)}
                </option>
              ))}
            </select>
          </label>

          {getModesForAdapter(adapter, capabilities).length > 0 && (
            <label className="form-field">
              <span>Startup Mode (CLI flags)</span>
              <select
                value={startupMode}
                onChange={(e) => setStartupMode(e.target.value)}
                data-testid="create-room-mode"
              >
                {getModesForAdapter(adapter, capabilities).map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
              </select>
              <code className="cmd-preview" data-testid="create-room-cmd-preview">
                $ {formatAgentCommandPreview(adapter, startupMode, resumeLast, task, capabilities)}
              </code>
            </label>
          )}

          {floors.length > 0 && (
            <label className="form-field">
              <span>Target Floor (Tầng đặt phòng)</span>
              <select
                value={targetFloorKey}
                onChange={(e) => {
                  const nextKey = e.target.value;
                  setTargetFloorKey(nextKey);
                  const fl = floors.find((f) => f.key === nextKey);
                  if (fl && fl.cwd && fl.cwd !== 'default') {
                    setCwd(fl.cwd);
                  }
                }}
                data-testid="create-room-floor-select"
              >
                {floors.map((fl) => (
                  <option key={`target-fl-${fl.key}`} value={fl.key}>
                    {fl.floorNumber}F · {fl.label}
                  </option>
                ))}
                <option value="">(Auto — match Workspace Path)</option>
              </select>
            </label>
          )}

          <label className="form-field">
            <span>Workspace Folder (1-click select)</span>
            <select
              value={workspaces.some((w) => w.path === cwd) ? cwd : ''}
              onChange={(e) => {
                if (e.target.value) setCwd(e.target.value);
              }}
              data-testid="create-room-cwd-select"
            >
              <option value="">-- Choose a project folder or type path below --</option>
              {workspaces
                .filter((w) => w.exists)
                .map((ws) => (
                  <option key={ws.path} value={ws.path}>
                    {ws.name} ({ws.path})
                  </option>
                ))}
            </select>
          </label>

          <label className="form-field">
            <span>Workspace Path (allowed root)</span>
            <input
              type="text"
              value={cwd}
              onChange={(e) => setCwd(e.target.value)}
              placeholder="/path/to/allowed/workspace"
              required
              data-testid="create-room-cwd"
            />
          </label>

          {workspaces.length > 0 && (
            <div className="workspace-chips" aria-label="Quick-pick allowed workspaces">
              <span className="chips-label">Quick Pick:</span>
              <div className="chips-row">
                {workspaces
                  .filter((w) => w.exists)
                  .slice(0, 6)
                  .map((ws) => (
                    <button
                      key={ws.path}
                      type="button"
                      className={`chip-btn ${cwd === ws.path ? 'active' : ''}`}
                      onClick={() => setCwd(ws.path)}
                      title={ws.path}
                    >
                      {ws.name}
                    </button>
                  ))}
              </div>
            </div>
          )}

          <label className="form-field">
            <span>Initial Task / Prompt (optional)</span>
            <input
              type="text"
              value={task}
              onChange={(e) => setTask(e.target.value)}
              placeholder="Optional task label or initial CLI prompt"
              maxLength={512}
              data-testid="create-room-task"
            />
          </label>

          {adapterSupportsResume(adapter) && (
            <label className="checkbox-field">
              <input
                type="checkbox"
                checked={resumeLast}
                onChange={(e) => setResumeLast(e.target.checked)}
                data-testid="create-room-resume"
              />
              <span>
                Resume / Continue last conversation (
                {adapter === 'gemini' ? '--resume latest' : '--continue'})
              </span>
            </label>
          )}

          <label className="checkbox-field">
            <input
              type="checkbox"
              checked={autoStart}
              onChange={(e) => setAutoStart(e.target.checked)}
              data-testid="create-room-autostart"
            />
            <span>Auto-start PTY session immediately</span>
          </label>

          {error && (
            <div className="inline-error" role="alert" data-testid="create-room-error">
              {error}
            </div>
          )}

          <div className="modal-actions">
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              data-testid="btn-cancel-create-room"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="btn-primary"
              disabled={submitting}
              data-testid="btn-submit-create-room"
            >
              {submitting ? 'Creating...' : 'Create Room'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
