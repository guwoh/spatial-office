import { useEffect, useState } from 'react';
import {
  DYNAMIC_ADAPTER_IDS,
  type DynamicAdapterId,
  type RoomState,
  type ServerCapabilities,
} from '@spatial-office/protocol';
import { deleteRoom, stopRoomHttp, updateRoom } from '../api/hubApi';
import {
  adapterSupportsResume,
  buildAgentStartupArgs,
  formatAgentCommandPreview,
  getModesForAdapter,
  inferModeAndResumeFromArgs,
} from '../utils/agentModes';
import type {
  CommandWithoutEnvelope,
  ConnectionStatus,
  TerminalEventHandlers,
} from '../hooks/useEngineConnection';
import { TerminalPane } from '../terminal/TerminalPane';
import { getRoomFloorKey, type FloorGroup } from '../utils/floors';
import { getStatusMeta, formatElapsed, formatShortTime } from '../utils/format';

interface RoomDrawerProps {
  room: RoomState;
  floors?: FloorGroup[];
  capabilities?: ServerCapabilities | null;
  connectionStatus: ConnectionStatus;
  reconnectCount: number;
  nowMs: number;
  isFullscreen?: boolean;
  onToggleFullscreen?: () => void;
  onClose: () => void;
  onStart: (room: RoomState) => void;
  onStop: (room: RoomState) => void;
  onRestart: (room: RoomState) => void;
  onPromptOption: (room: RoomState, option: string) => void;
  onRoomDeleted: (roomId: string) => void;
  onRoomMovedFloor?: (floorKey: string) => void;
  sendCommand: (cmd: CommandWithoutEnvelope) => string | null;
  registerTerminalHandlers: (
    roomId: string,
    handlers: TerminalEventHandlers,
  ) => () => void;
}

export function RoomDrawer({
  room,
  floors = [],
  capabilities = null,
  connectionStatus,
  reconnectCount,
  nowMs,
  isFullscreen = false,
  onToggleFullscreen,
  onClose,
  onStart,
  onStop,
  onRestart,
  onPromptOption,
  onRoomDeleted,
  onRoomMovedFloor,
  sendCommand,
  registerTerminalHandlers,
}: RoomDrawerProps) {
  const [quickInput, setQuickInput] = useState('');
  const [editing, setEditing] = useState(false);
  const [editName, setEditName] = useState(room.name);
  const [editAdapter, setEditAdapter] = useState<DynamicAdapterId>(
    (DYNAMIC_ADAPTER_IDS.includes(room.adapter as DynamicAdapterId)
      ? room.adapter
      : 'shell') as DynamicAdapterId,
  );
  const [editTask, setEditTask] = useState(room.task.name ?? '');
  const [editFloorKey, setEditFloorKey] = useState<string>(getRoomFloorKey(room));
  const initialMode = inferModeAndResumeFromArgs(room.adapter, room.launchArgs, capabilities);
  const [quickMode, setQuickMode] = useState(initialMode.mode);
  const [quickResume, setQuickResume] = useState(initialMode.resumeLast);
  const [switchingMode, setSwitchingMode] = useState(false);
  const [savingEdit, setSavingEdit] = useState(false);

  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [controlsOpen, setControlsOpen] = useState<boolean>(() => {
    if (isFullscreen) return false;
    return typeof window !== 'undefined' ? window.innerWidth > 1024 : true;
  });

  useEffect(() => {
    if (isFullscreen) {
      setControlsOpen(false);
    } else if (typeof window !== 'undefined' && window.innerWidth > 1024) {
      setControlsOpen(true);
    }
  }, [isFullscreen]);

  const launchArgsKey = JSON.stringify(room.launchArgs ?? []);
  useEffect(() => {
    const inferred = inferModeAndResumeFromArgs(room.adapter, room.launchArgs, capabilities);
    setQuickMode(inferred.mode);
    setQuickResume(inferred.resumeLast);
  }, [room.roomId, room.adapter, launchArgsKey, capabilities]);

  useEffect(() => {
    setEditing(false);
    setConfirmingDelete(false);
    setMutationError(null);
    setEditName(room.name);
    setEditAdapter(
      (DYNAMIC_ADAPTER_IDS.includes(room.adapter as DynamicAdapterId)
        ? room.adapter
        : 'shell') as DynamicAdapterId,
    );
    setEditTask(room.task.name ?? '');
    setEditFloorKey(getRoomFloorKey(room));
  }, [room.roomId]);

  const meta = getStatusMeta(room.status);
  const elapsed = formatElapsed(room.task.startedAt ?? room.process.startedAt, nowMs);
  const isRunning = room.process.status === 'RUNNING';
  const isDisconnected = connectionStatus !== 'connected';

  const handleQuickSend = (e: React.FormEvent) => {
    e.preventDefault();
    if (!room.runId || !isRunning) return;
    const text = quickInput;
    if (!text) return;
    sendCommand({
      type: 'terminal.input',
      roomId: room.roomId,
      runId: room.runId,
      payload: { data: `${text}\r` },
    });
    setQuickInput('');
  };

  const handleApplyModeAndRestart = async () => {
    setSwitchingMode(true);
    setMutationError(null);
    try {
      // Engine requires room to be stopped before PATCHing launch args.
      // Omit expectedVersion so benign output heartbeats never trigger stale-version errors;
      // runId already uniquely guards against stopping a different run.
      if (isRunning && room.runId) {
        const stopRes = await stopRoomHttp(room.roomId, room.runId);
        if (!stopRes.ok) {
          setMutationError(stopRes.message || 'Failed to stop room before switching mode');
          return;
        }
      }
      const args =
        buildAgentStartupArgs({
          adapter: room.adapter,
          mode: quickMode,
          resumeLast: quickResume,
          capabilities,
        }) ?? [];
      const res = await updateRoom(room.roomId, { args });
      if (!res.ok || !res.room) {
        setMutationError(res.message || 'Failed to update startup mode');
        return;
      }
      onStart(res.room);
      if (isFullscreen || (typeof window !== 'undefined' && window.innerWidth <= 1024)) {
        setControlsOpen(false);
      }
    } catch (err) {
      setMutationError(err instanceof Error ? err.message : 'Failed to switch mode');
    } finally {
      setSwitchingMode(false);
    }
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = editName.trim();
    if (!trimmedName) {
      setMutationError('Room name cannot be empty.');
      return;
    }
    setSavingEdit(true);
    setMutationError(null);
    try {
      const payload: Parameters<typeof updateRoom>[1] = {};
      if (trimmedName !== room.name) payload.name = trimmedName;
      if (editAdapter !== room.adapter) payload.adapter = editAdapter;
      const currentFloorKey = getRoomFloorKey(room);
      if (editFloorKey && editFloorKey !== currentFloorKey) {
        payload.floorKey = editFloorKey;
      }
      const nextTask = editTask.trim() ? editTask.trim() : null;
      if (nextTask !== (room.task.name ?? null)) {
        payload.task = nextTask;
      }
      if (Object.keys(payload).length === 0) {
        setEditing(false);
        return;
      }
      const res = await updateRoom(room.roomId, payload);
      if (!res.ok) {
        setMutationError(res.message || 'Failed to update room.');
        return;
      }
      if (payload.floorKey && onRoomMovedFloor) {
        onRoomMovedFloor(payload.floorKey);
      }
      setEditing(false);
    } catch (err) {
      setMutationError(err instanceof Error ? err.message : 'Failed to update room.');
    } finally {
      setSavingEdit(false);
    }
  };

  const handleConfirmDelete = async () => {
    setDeleting(true);
    setMutationError(null);
    try {
      const res = await deleteRoom(room.roomId);
      if (!res.ok) {
        setMutationError(res.message || 'Failed to delete room.');
        return;
      }
      onRoomDeleted(room.roomId);
    } catch (err) {
      setMutationError(err instanceof Error ? err.message : 'Failed to delete room.');
    } finally {
      setDeleting(false);
    }
  };

  const sendControlKey = (data: string) => {
    if (!room.runId || !isRunning || isDisconnected) return;
    sendCommand({
      type: 'terminal.input',
      roomId: room.roomId,
      runId: room.runId,
      payload: { data },
    });
  };

  return (
    <aside
      className={`room-drawer ${isFullscreen ? 'drawer-fullscreen' : ''}`}
      aria-label={`Room details for ${room.name}`}
      data-testid="room-drawer"
      data-room-id={room.roomId}
    >
      <div className="drawer-header">
        <div className="drawer-title-group">
          <div className="drawer-title-row">
            <h2>{room.name}</h2>
            <span
              className={`status-pill status-${room.status.toLowerCase()}`}
              style={{
                color: meta.accentCss,
                backgroundColor: meta.badgeBgCss,
              }}
              data-testid="drawer-room-status"
            >
              <span aria-hidden="true">{meta.glyph}</span> {room.status}
            </span>
          </div>
          {controlsOpen && (
            <div className="detail-meta">
              <span>{room.roomId}</span>
              <span>Adapter: {room.adapter}</span>
              <span>Process: {room.process.status}</span>
              <span>{room.process.pid ? `PID ${room.process.pid}` : 'No PID'}</span>
              <span>Elapsed: {elapsed}</span>
            </div>
          )}
        </div>
        <div className="drawer-header-actions">
          {!controlsOpen && !isRunning && (
            <button
              type="button"
              className="drawer-quick-start-btn"
              disabled={isDisconnected || switchingMode}
              onClick={() => onStart(room)}
              title="Start terminal session"
              data-testid="btn-room-quick-start"
            >
              ▶ Start
            </button>
          )}
          <button
            type="button"
            className={`drawer-controls-toggle ${controlsOpen ? 'active' : ''}`}
            onClick={() => setControlsOpen((prev) => !prev)}
            aria-expanded={controlsOpen}
            aria-label={controlsOpen ? 'Hide room tools' : 'Show room tools'}
            title={controlsOpen ? 'Collapse tools for maximum terminal space' : 'Expand room controls & CLI mode'}
            data-testid="btn-toggle-drawer-controls"
          >
            ⚙{controlsOpen ? ' Hide' : ''}
          </button>
          {onToggleFullscreen && (
            <button
              type="button"
              className="drawer-fullscreen-btn"
              onClick={onToggleFullscreen}
              aria-label={isFullscreen ? 'Exit fullscreen terminal' : 'Fullscreen terminal'}
              title={isFullscreen ? 'Split view' : 'Fullscreen terminal'}
              data-testid="btn-drawer-fullscreen"
            >
              {isFullscreen ? '⤢ Split' : '⛶ Full'}
            </button>
          )}
          <button
            type="button"
            className="drawer-close-btn"
            onClick={onClose}
            aria-label="Close room drawer"
            data-testid="btn-close-drawer"
          >
            ×
          </button>
        </div>
      </div>

      {controlsOpen && (
      <div className="drawer-controls-panel" data-testid="drawer-controls-panel">
      <div className="drawer-controls">
        <button
          type="button"
          onClick={() => onStart(room)}
          disabled={isDisconnected || isRunning || switchingMode}
          data-testid="btn-room-start"
        >
          Start
        </button>
        <button
          type="button"
          onClick={() => onStop(room)}
          disabled={isDisconnected || !room.runId || !isRunning || switchingMode}
          data-testid="btn-room-stop"
        >
          Stop
        </button>
        <button
          type="button"
          onClick={() => onRestart(room)}
          disabled={isDisconnected || switchingMode}
          data-testid="btn-room-restart"
        >
          Restart
        </button>
        <button
          type="button"
          onClick={() => {
            setEditing((prev) => {
              const next = !prev;
              if (next) {
                setEditName(room.name);
                setEditAdapter(
                  (DYNAMIC_ADAPTER_IDS.includes(room.adapter as DynamicAdapterId)
                    ? room.adapter
                    : 'shell') as DynamicAdapterId,
                );
                setEditTask(room.task.name ?? '');
                setEditFloorKey(getRoomFloorKey(room));
              }
              return next;
            });
            setConfirmingDelete(false);
            setMutationError(null);
          }}
          disabled={isDisconnected || isRunning || switchingMode}
          title={isRunning ? 'Stop room before editing name, adapter, or floor' : 'Edit room'}
          data-testid="btn-room-edit"
        >
          {editing ? 'Cancel Edit' : 'Edit'}
        </button>
        {!confirmingDelete ? (
          <button
            type="button"
            className="btn-danger-outline"
            disabled={isDisconnected || switchingMode}
            onClick={() => {
              setConfirmingDelete(true);
              setEditing(false);
              setMutationError(null);
            }}
            data-testid="btn-room-delete"
          >
            Delete
          </button>
        ) : (
          <span className="delete-confirm-group">
            <button
              type="button"
              className="btn-reject"
              disabled={deleting}
              onClick={() => void handleConfirmDelete()}
              data-testid="btn-room-delete-confirm"
            >
              {deleting ? 'Deleting...' : 'Confirm Delete'}
            </button>
            <button
              type="button"
              disabled={deleting}
              onClick={() => setConfirmingDelete(false)}
              data-testid="btn-room-delete-cancel"
            >
              Cancel
            </button>
          </span>
        )}
        <span className="drawer-run-id" title={room.runId ?? 'No active run'}>
          Run: {room.runId ?? 'none'} · v{room.version}
        </span>
      </div>

      {getModesForAdapter(room.adapter, capabilities).length > 0 && (
        <div className="drawer-mode-bar" aria-label="Switch agent startup mode">
          <span className="drawer-mode-label">Mode</span>
          <select
            value={quickMode}
            onChange={(e) => setQuickMode(e.target.value)}
            disabled={isDisconnected || switchingMode}
            data-testid="drawer-mode-select"
          >
            {getModesForAdapter(room.adapter, capabilities).map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
          {adapterSupportsResume(room.adapter) && (
            <label className="drawer-mode-resume">
              <input
                type="checkbox"
                checked={quickResume}
                onChange={(e) => setQuickResume(e.target.checked)}
                disabled={isDisconnected || switchingMode}
                data-testid="drawer-mode-resume"
              />
              <span>Resume</span>
            </label>
          )}
          <button
            type="button"
            className="btn-primary btn-compact"
            disabled={isDisconnected || switchingMode}
            onClick={() => void handleApplyModeAndRestart()}
            data-testid="btn-apply-mode-restart"
            title={`Stop & relaunch as: ${formatAgentCommandPreview(room.adapter, quickMode, quickResume, undefined, capabilities)}`}
          >
            {switchingMode ? 'Applying...' : 'Apply & Restart'}
          </button>
          <code className="drawer-mode-preview" data-testid="drawer-mode-preview">
            {formatAgentCommandPreview(room.adapter, quickMode, quickResume, undefined, capabilities)}
          </code>
        </div>
      )}
      </div>
      )}

      {mutationError && (
        <div className="inline-error" role="alert" data-testid="drawer-mutation-error">
          <span>{mutationError}</span>
          <button
            type="button"
            className="inline-error-close"
            onClick={() => setMutationError(null)}
            aria-label="Dismiss error"
            title="Dismiss"
          >
            ×
          </button>
        </div>
      )}

      {editing && (
        <form
          className="drawer-edit-form"
          onSubmit={handleSaveEdit}
          data-testid="room-edit-form"
        >
          <div className="drawer-edit-row">
            <label>
              <span>Name</span>
              <input
                type="text"
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
                maxLength={128}
                required
                data-testid="edit-room-name"
              />
            </label>
            <label>
              <span>Adapter</span>
              <select
                value={editAdapter}
                onChange={(e) => setEditAdapter(e.target.value as DynamicAdapterId)}
                data-testid="edit-room-adapter"
              >
                {DYNAMIC_ADAPTER_IDS.map((id) => (
                  <option key={id} value={id}>
                    {id === 'shell'
                      ? capabilities?.isWindows
                        ? 'terminal (PowerShell / CMD)'
                        : 'terminal (Bash / tmux)'
                      : id}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="drawer-edit-row">
            <label>
              <span>Task Label</span>
              <input
                type="text"
                value={editTask}
                onChange={(e) => setEditTask(e.target.value)}
                placeholder="Optional task label"
                data-testid="edit-room-task"
              />
            </label>
            {floors.length > 0 && (
              <label>
                <span>Floor</span>
                <select
                  value={editFloorKey}
                  onChange={(e) => setEditFloorKey(e.target.value)}
                  data-testid="edit-room-floor"
                >
                  {floors.map((fl) => (
                    <option key={fl.key} value={fl.key}>
                      {fl.floorNumber}F · {fl.label}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <button
              type="submit"
              className="btn-primary"
              disabled={savingEdit}
              data-testid="btn-save-room-edit"
            >
              {savingEdit ? 'Saving...' : 'Save'}
            </button>
          </div>
        </form>
      )}

      {room.pendingInput && (
        <section className="prompt-banner" data-testid="prompt-banner" role="region" aria-label="Pending approval prompt">
          <div className="prompt-text">
            <strong>
              ▲ Input Required ({room.pendingInput.kind}):
            </strong>{' '}
            <span>{room.pendingInput.message}</span>
            <div className="prompt-id-meta">Prompt ID: {room.pendingInput.id}</div>
          </div>
          {(room.pendingInput.kind === 'CONFIRMATION' ||
            room.pendingInput.kind === 'CHOICE') &&
          room.pendingInput.options.length > 0 ? (
            <div className="prompt-options">
              {room.pendingInput.options.map((opt) => (
                <button
                  key={opt}
                  type="button"
                  className={opt === 'yes' ? 'btn-approve' : 'btn-reject'}
                  disabled={isDisconnected}
                  onClick={() => onPromptOption(room, opt)}
                  data-testid={`prompt-option-${opt}`}
                >
                  {opt}
                </button>
              ))}
            </div>
          ) : (
            <div className="prompt-manual-note">
              Unknown or free-text prompt: respond manually in the terminal below.
            </div>
          )}
        </section>
      )}

      <section className="terminal-section">
        <TerminalPane
          key={room.roomId}
          roomId={room.roomId}
          runId={room.runId}
          isRunning={isRunning}
          connectionStatus={connectionStatus}
          reconnectCount={reconnectCount}
          sendCommand={sendCommand}
          registerTerminalHandlers={registerTerminalHandlers}
        />
      </section>

      <div className="touch-cli-keybar" data-testid="touch-cli-keybar" role="toolbar" aria-label="Touch CLI keys">
        {[
          { label: 'Esc', data: '\x1b' },
          { label: 'Tab', data: '\t' },
          { label: 'Ctrl+C', data: '\x03' },
          { label: 'Ctrl+D', data: '\x04' },
          { label: 'Clear', data: '\x0c' },
          { label: '↑', data: '\x1b[A' },
          { label: '↓', data: '\x1b[B' },
          { label: '←', data: '\x1b[D' },
          { label: '→', data: '\x1b[C' },
          { label: 'PgUp', data: '\x1b[5~' },
          { label: 'PgDn', data: '\x1b[6~' },
          { label: 'Enter', data: '\r' },
        ].map((k) => (
          <button
            key={k.label}
            type="button"
            disabled={isDisconnected || !isRunning || !room.runId}
            onClick={() => sendControlKey(k.data)}
            data-testid={`touch-key-${k.label.toLowerCase().replace(/[^a-z0-9]/g, '')}`}
          >
            {k.label}
          </button>
        ))}
      </div>

      <form className="quick-input-bar" onSubmit={handleQuickSend}>
        <input
          type="text"
          value={quickInput}
          onChange={(e) => setQuickInput(e.target.value)}
          placeholder={
            isRunning
              ? 'Type command or input to send to PTY...'
              : 'Start session to send terminal input'
          }
          disabled={isDisconnected || !isRunning}
          aria-label="Send terminal input"
          data-testid="quick-input-field"
        />
        <button
          type="submit"
          disabled={isDisconnected || !isRunning || quickInput.length === 0}
          data-testid="quick-input-send"
        >
          Send
        </button>
      </form>

      {controlsOpen && (
        <footer className="drawer-footer">
          <span>Task: {room.task.name ?? 'none'} ({room.task.status})</span>
          <span>Last out: {formatShortTime(room.activity.lastOutputAt)}</span>
          <span>Files: {room.activity.filesChanged}</span>
          {room.statusReason && <span>Reason: {room.statusReason}</span>}
        </footer>
      )}
    </aside>
  );
}
