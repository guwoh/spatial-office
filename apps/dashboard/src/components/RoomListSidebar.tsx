import { useRef, useState } from 'react';
import type { RoomState } from '@spatial-office/protocol';
import { getStatusMeta, formatElapsed } from '../utils/format';
import type { FloorGroup } from '../utils/floors';

interface RoomListSidebarProps {
  rooms: RoomState[];
  floors: FloorGroup[];
  activeFloorKey: string;
  selectedRoomId: string | null;
  onSelectRoom: (roomId: string) => void;
  onSelectFloor: (floorKey: string) => void;
  onOpenCreateRoom: (initialCwd?: string, initialFloorKey?: string) => void;
  onOpenAddFloor: () => void;
  onRenameFloor?: (floor: FloorGroup, nextLabel: string) => void;
  onRemoveCustomFloor?: (floorKey: string) => void;
  nowMs: number;
}

export function RoomListSidebar({
  rooms,
  floors,
  activeFloorKey,
  selectedRoomId,
  onSelectRoom,
  onSelectFloor,
  onOpenCreateRoom,
  onOpenAddFloor,
  onRenameFloor,
  onRemoveCustomFloor,
  nowMs,
}: RoomListSidebarProps) {
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [editingFloorKey, setEditingFloorKey] = useState<string | null>(null);
  const [editingLabel, setEditingLabel] = useState('');
  let globalIdx = 0;

  const commitFloorRename = (floor: FloorGroup) => {
    const trimmed = editingLabel.trim();
    setEditingFloorKey(null);
    if (trimmed && trimmed !== floor.label && onRenameFloor) {
      onRenameFloor(floor, trimmed);
    }
  };

  const handleKeyDown = (index: number, e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (rooms.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const next = (index + 1) % rooms.length;
      buttonRefs.current[next]?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const prev = (index - 1 + rooms.length) % rooms.length;
      buttonRefs.current[prev]?.focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      buttonRefs.current[0]?.focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      buttonRefs.current[rooms.length - 1]?.focus();
    }
  };

  return (
    <aside className="room-sidebar" aria-label="Accessible room list">
      <div className="sidebar-header">
        <div>
          <h2>Floors &amp; Terminals</h2>
          <span className="sidebar-hint">Each floor = 1 project</span>
        </div>
        <div className="sidebar-header-actions">
          <button
            type="button"
            className="btn-floor-add btn-compact"
            onClick={onOpenAddFloor}
            title="Add a new project floor"
            data-testid="btn-add-floor"
          >
            + Floor
          </button>
          <button
            type="button"
            className="btn-primary btn-compact"
            onClick={() => onOpenCreateRoom()}
            data-testid="btn-new-room"
          >
            + New Room
          </button>
        </div>
      </div>

      {floors.length > 1 && (
        <button
          type="button"
          className={`building-view-btn ${activeFloorKey === 'BUILDING' ? 'active' : ''}`}
          onClick={() => onSelectFloor('BUILDING')}
          data-testid="btn-building-view"
        >
          <span>🏢 Building View</span>
          <span className="floor-count">{floors.length}F</span>
        </button>
      )}

      {floors.map((floor) => {
        const isFloorActive =
          activeFloorKey === floor.key ||
          activeFloorKey === 'BUILDING' ||
          activeFloorKey === 'ALL';
        const isEmpty = floor.rooms.length === 0;
        return (
          <div
            key={floor.key}
            className={`floor-section ${isFloorActive ? 'active-floor' : ''}`}
          >
            <div className="floor-section-header">
              {editingFloorKey === floor.key ? (
                <form
                  className="floor-rename-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    commitFloorRename(floor);
                  }}
                >
                  <span className="floor-tag">{floor.floorNumber}F</span>
                  <input
                    type="text"
                    className="floor-rename-input"
                    value={editingLabel}
                    onChange={(e) => setEditingLabel(e.target.value)}
                    onBlur={() => commitFloorRename(floor)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        e.stopPropagation();
                        setEditingFloorKey(null);
                      }
                    }}
                    maxLength={48}
                    autoFocus
                    aria-label={`Rename ${floor.floorNumber}F`}
                    data-testid={`floor-rename-input-${floor.floorNumber}`}
                  />
                </form>
              ) : (
                <button
                  type="button"
                  className={`floor-section-title ${activeFloorKey === floor.key ? 'active' : ''} ${floor.waitingCount > 0 ? 'has-waiting' : ''}`}
                  onClick={() => onSelectFloor(floor.key)}
                  onDoubleClick={() => {
                    if (!onRenameFloor) return;
                    setEditingFloorKey(floor.key);
                    setEditingLabel(floor.label);
                  }}
                  title={`${floor.cwd} (Double-click to rename)`}
                >
                  <span className="floor-tag">{floor.floorNumber}F</span>
                  <span className="floor-name">{floor.label}</span>
                  <span className="floor-count">{floor.rooms.length}</span>
                  {floor.waitingCount > 0 && (
                    <span className="floor-alert-dot" title="Waiting for confirmation">
                      !
                    </span>
                  )}
                </button>
              )}
              {onRenameFloor && editingFloorKey !== floor.key && (
                <button
                  type="button"
                  className="floor-rename-btn"
                  onClick={() => {
                    setEditingFloorKey(floor.key);
                    setEditingLabel(floor.label);
                  }}
                  title={`Rename ${floor.floorNumber}F`}
                  aria-label={`Rename ${floor.floorNumber}F`}
                  data-testid={`btn-rename-floor-${floor.floorNumber}`}
                >
                  ✎
                </button>
              )}
              <button
                type="button"
                className="floor-add-btn"
                onClick={() => onOpenCreateRoom(floor.cwd, floor.key)}
                title={`Add terminal to ${floor.floorNumber}F (${floor.label})`}
              >
                +
              </button>
              {onRemoveCustomFloor && (
                <button
                  type="button"
                  className="floor-remove-btn"
                  onClick={() => onRemoveCustomFloor(floor.key)}
                  title={
                    isEmpty
                      ? `Remove empty floor ${floor.floorNumber}F (${floor.label})`
                      : `Delete ${floor.floorNumber}F (${floor.label}) and its ${floor.rooms.length} terminal(s)`
                  }
                  aria-label={`Remove floor ${floor.label}`}
                  data-testid={`btn-remove-floor-${floor.floorNumber}`}
                >
                  ×
                </button>
              )}
            </div>

            {isEmpty ? (
              <div className="floor-empty-hint">
                Empty floor — click + to add terminal
              </div>
            ) : (
              <ul className="room-list" role="list">
                {floor.rooms.map((room) => {
                  const idx = globalIdx++;
                  const active = selectedRoomId === room.roomId;
                  const meta = getStatusMeta(room.status);
                  const elapsed = formatElapsed(
                    room.task.startedAt ?? room.process.startedAt,
                    nowMs,
                  );

                  return (
                    <li key={room.roomId}>
                      <button
                        ref={(el) => {
                          buttonRefs.current[idx] = el;
                        }}
                        type="button"
                        className={`room-card ${active ? 'selected' : ''} ${room.status === 'WAITING_INPUT' ? 'needs-confirm' : ''}`}
                        aria-pressed={active}
                        onClick={() => onSelectRoom(room.roomId)}
                        onKeyDown={(e) => handleKeyDown(idx, e)}
                        data-testid={`room-item-${room.roomId}`}
                        data-room-status={room.status}
                      >
                        <div className="room-card-header">
                          <span className="room-name">{room.name}</span>
                          <span
                            className={`status-pill status-${room.status.toLowerCase()}`}
                            style={{
                              color: meta.accentCss,
                              backgroundColor: meta.badgeBgCss,
                            }}
                          >
                            <span aria-hidden="true">{meta.glyph}</span> {meta.shortCode}
                          </span>
                        </div>
                        <div className="room-card-meta">
                          <span>{room.adapter}</span>
                          <span>{room.process.pid ? `PID ${room.process.pid}` : 'Stopped'}</span>
                          <span>{elapsed}</span>
                        </div>
                        {room.task.name && (
                          <div className="room-card-task">
                            {room.task.name}
                            {room.task.progress !== null ? ` (${room.task.progress}%)` : ''}
                          </div>
                        )}
                        {room.pendingInput && (
                          <div className="room-card-alert">
                            ▲ Input required: {room.pendingInput.message}
                          </div>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        );
      })}
    </aside>
  );
}
