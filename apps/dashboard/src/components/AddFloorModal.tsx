import { useEffect, useRef, useState } from 'react';
import {
  DYNAMIC_ADAPTER_IDS,
  type DynamicAdapterId,
  type RoomState,
  type ServerCapabilities,
  type WorkspaceEntry,
} from '@spatial-office/protocol';
import {
  createRoom,
  fetchWorkspaces,
  upsertPersistedFloor,
} from '../api/hubApi';
import {
  adapterSupportsResume,
  buildAgentStartupArgs,
  formatAgentCommandPreview,
  getModesForAdapter,
} from '../utils/agentModes';
import {
  folderLabel,
  normalizeFloorKey,
  type CustomFloorSpec,
} from '../utils/floors';

interface AddFloorModalProps {
  isOpen: boolean;
  existingFloorKeys: string[];
  capabilities?: ServerCapabilities | null;
  onClose: () => void;
  onFloorAdded: (floor: CustomFloorSpec, createdRoom?: RoomState) => void;
}

function getFloorAdapterLabel(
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

export function AddFloorModal({
  isOpen,
  existingFloorKeys,
  capabilities = null,
  onClose,
  onFloorAdded,
}: AddFloorModalProps) {
  const [cwd, setCwd] = useState('');
  const [label, setLabel] = useState('');
  const [withRoom, setWithRoom] = useState(true);
  const [terminalName, setTerminalName] = useState('');
  const [adapter, setAdapter] = useState<DynamicAdapterId>('shell');
  const [startupMode, setStartupMode] = useState('default');
  const [resumeLast, setResumeLast] = useState(false);
  const [workspaces, setWorkspaces] = useState<WorkspaceEntry[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const existingKeysRef = useRef<string[]>(existingFloorKeys);
  existingKeysRef.current = existingFloorKeys;
  const wasOpenRef = useRef(false);

  useEffect(() => {
    const justOpened = isOpen && !wasOpenRef.current;
    wasOpenRef.current = isOpen;
    if (!justOpened) return;

    setError(null);
    let cancelled = false;
    void fetchWorkspaces()
      .then((list) => {
        if (cancelled) return;
        setWorkspaces(list);
        setCwd((prev) => {
          if (prev.trim().length > 0) return prev;
          const existingSet = new Set(existingKeysRef.current);
          const firstUnused = list.find(
            (w) => w.exists && !existingSet.has(normalizeFloorKey(w.path)),
          );
          const firstExisting = list.find((w) => w.exists);
          return (firstUnused ?? firstExisting)?.path ?? '';
        });
      })
      .catch(() => {
        // Non-fatal: user can type workspace path manually
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen]);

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

  const trimmedCwd = cwd.trim();
  const effectiveLabel = label.trim() || folderLabel(trimmedCwd);
  const defaultTerminalName = `${effectiveLabel} (${adapter})`;
  const existingKeySet = new Set(existingFloorKeys);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!trimmedCwd) {
      setError('Workspace folder path is required.');
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const baseKey = normalizeFloorKey(trimmedCwd);
      let desiredFloorKey = baseKey;
      if (existingKeySet.has(baseKey)) {
        const slug =
          effectiveLabel
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-|-$/g, '')
            .slice(0, 20) || 'floor';
        const suffix = Math.random().toString(36).slice(2, 6);
        desiredFloorKey = `floor-${slug}-${suffix}`;
      }

      // Validate & persist the floor in SQLite first (catches invalid/unauthorized paths cleanly)
      const persisted = await upsertPersistedFloor(
        trimmedCwd,
        effectiveLabel,
        desiredFloorKey,
      );
      const savedFloor = persisted.floors.find(
        (f) => f.floorKey === persisted.floorKey,
      );
      const canonicalCwd = savedFloor?.cwd ?? trimmedCwd;

      let createdRoom: RoomState | undefined;
      if (withRoom) {
        const finalTerminalName = terminalName.trim() || defaultTerminalName;
        const args = buildAgentStartupArgs({
          adapter,
          mode: startupMode,
          resumeLast,
          capabilities,
        });

        const res = await createRoom({
          name: finalTerminalName,
          adapter,
          cwd: canonicalCwd,
          floorKey: persisted.floorKey,
          ...(args ? { args } : {}),
          autoStart: true,
        });
        if (!res.ok || !res.room) {
          setError(res.message || 'Failed to launch initial terminal on this floor.');
          return;
        }
        createdRoom = res.room;
      }

      onFloorAdded(
        { key: persisted.floorKey, cwd: canonicalCwd, label: effectiveLabel },
        createdRoom,
      );
      setCwd('');
      setLabel('');
      setTerminalName('');
      setResumeLast(false);
      onClose();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Failed to add floor.',
      );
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
        aria-labelledby="add-floor-title"
        data-testid="add-floor-modal"
      >
        <div className="modal-header">
          <h2 id="add-floor-title">Add Project Floor</h2>
          <button
            type="button"
            className="drawer-close-btn"
            onClick={onClose}
            aria-label="Close add floor modal"
            data-testid="btn-close-add-floor"
          >
            ×
          </button>
        </div>

        <form className="modal-form" onSubmit={handleSubmit}>
          <label className="form-field">
            <span>Workspace Folder (1-click select)</span>
            <select
              value={workspaces.some((w) => w.path === cwd) ? cwd : ''}
              onChange={(e) => {
                if (e.target.value) setCwd(e.target.value);
              }}
              data-testid="add-floor-cwd-select"
            >
              <option value="">-- Choose a project folder or type path below --</option>
              {workspaces
                .filter((w) => w.exists)
                .map((ws) => {
                  const alreadyExists = existingKeySet.has(
                    normalizeFloorKey(ws.path),
                  );
                  return (
                    <option key={ws.path} value={ws.path}>
                      {ws.name} ({ws.path})
                      {alreadyExists ? ' [existing floor]' : ''}
                    </option>
                  );
                })}
            </select>
          </label>

          <label className="form-field">
            <span>Workspace Path</span>
            <input
              type="text"
              value={cwd}
              onChange={(e) => setCwd(e.target.value)}
              placeholder="/path/to/project/folder"
              required
              autoFocus
              data-testid="add-floor-cwd"
            />
          </label>

          <label className="form-field">
            <span>Floor / Department Name (optional)</span>
            <input
              type="text"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder={folderLabel(trimmedCwd)}
              maxLength={80}
              data-testid="add-floor-label"
            />
          </label>

          <label className="checkbox-field">
            <input
              type="checkbox"
              checked={withRoom}
              onChange={(e) => setWithRoom(e.target.checked)}
              data-testid="add-floor-with-room"
            />
            <span>Also launch initial terminal on this floor</span>
          </label>

          {withRoom && (
            <>
              <label className="form-field">
                <span>Terminal Name</span>
                <input
                  type="text"
                  value={terminalName}
                  onChange={(e) => setTerminalName(e.target.value)}
                  placeholder={defaultTerminalName}
                  maxLength={128}
                  data-testid="add-floor-terminal-name"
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
                  data-testid="add-floor-adapter"
                >
                  {DYNAMIC_ADAPTER_IDS.map((id) => (
                    <option key={id} value={id}>
                      {getFloorAdapterLabel(id, capabilities)}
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
                    data-testid="add-floor-mode"
                  >
                    {getModesForAdapter(adapter, capabilities).map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label}
                      </option>
                    ))}
                  </select>
                  <code className="cmd-preview" data-testid="add-floor-cmd-preview">
                    $ {formatAgentCommandPreview(adapter, startupMode, resumeLast, undefined, capabilities)}
                  </code>
                </label>
              )}

              {adapterSupportsResume(adapter) && (
                <label className="checkbox-field">
                  <input
                    type="checkbox"
                    checked={resumeLast}
                    onChange={(e) => setResumeLast(e.target.checked)}
                    data-testid="add-floor-resume"
                  />
                  <span>
                    Resume / Continue ({adapter === 'gemini' ? '--resume latest' : '--continue'})
                  </span>
                </label>
              )}
            </>
          )}

          {error && (
            <div
              className="inline-error"
              role="alert"
              data-testid="add-floor-error"
            >
              {error}
            </div>
          )}

          <div className="modal-actions">
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              data-testid="btn-cancel-add-floor"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="btn-primary"
              disabled={submitting}
              data-testid="btn-submit-add-floor"
            >
              {submitting
                ? withRoom
                  ? 'Adding Floor & Launching...'
                  : 'Adding Floor...'
                : withRoom
                  ? 'Add Floor & Launch'
                  : 'Add Floor'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
