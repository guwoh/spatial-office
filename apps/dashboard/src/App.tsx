import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RoomState, ServerCapabilities } from '@spatial-office/protocol';
import { useEngineConnection } from './hooks/useEngineConnection';
import { SpatialOfficeCanvas } from './spatial/SpatialOfficeCanvas';
import { RoomListSidebar } from './components/RoomListSidebar';
import { RoomDrawer } from './components/RoomDrawer';
import { CreateRoomModal } from './components/CreateRoomModal';
import { AddFloorModal } from './components/AddFloorModal';
import {
  deletePersistedFloor,
  deleteRoom,
  fetchEngineSettings,
  fetchPersistedFloors,
  fetchServerCapabilities,
  updateEngineSettings,
  upsertPersistedFloor,
} from './api/hubApi';
import {
  getFloorSpecKey,
  getRoomFloorKey,
  groupRoomsIntoFloors,
  loadCustomFloors,
  normalizeFloorKey,
  saveCustomFloors,
  type CustomFloorSpec,
  type FloorGroup,
} from './utils/floors';

const DEFAULT_SIDEBAR_W = 268;
const DEFAULT_DRAWER_W = 520;

function readSavedWidth(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    const n = Number.parseInt(raw, 10);
    if (Number.isFinite(n)) return Math.min(max, Math.max(min, n));
  } catch {
    // Ignore storage errors
  }
  return fallback;
}

function defaultProfileForRoom(room: RoomState): string {
  if (room.defaultProfileId) return room.defaultProfileId;
  if (room.roomId === 'room-001') return 'demo-shell';
  if (room.roomId === 'room-002') return 'demo-work';
  if (room.roomId === 'room-003') return 'demo-prompt';
  return `dyn-${room.roomId}`;
}

const SAVED_FLOOR_KEY = 'sas.activeFloorKey';
const SAVED_ROOM_KEY = 'sas.selectedRoomId';
const SAVED_RUNNING_ROOMS_KEY = 'sas.lastRunningRoomIds';
const FLOORS_MIGRATED_KEY = 'sas.floorsMigratedV1';

function readSavedString(key: string): string | null {
  try {
    const val = window.localStorage.getItem(key);
    return val && val.trim().length > 0 ? val : null;
  } catch {
    return null;
  }
}

function readSavedStringList(key: string): string[] {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((v): v is string => typeof v === 'string')
      : [];
  } catch {
    return [];
  }
}

export function App() {
  const {
    status,
    rooms,
    engineInstanceId,
    lastError,
    lastErrorId,
    clearError,
    reportError,
    reconnectCount,
    sendCommand,
    registerTerminalHandlers,
  } = useEngineConnection();

  const [capabilities, setCapabilities] = useState<ServerCapabilities | null>(null);
  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(() =>
    readSavedString(SAVED_ROOM_KEY),
  );
  const [narrowView, setNarrowView] = useState<'office' | 'list'>('office');
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [createModalCwd, setCreateModalCwd] = useState<string | null>(null);
  const [createModalFloorKey, setCreateModalFloorKey] = useState<string | null>(null);
  const [addFloorModalOpen, setAddFloorModalOpen] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem('sas.sidebarOpen');
      if (saved === '0') return false;
      if (saved === '1') return true;
    } catch {
      // ignore
    }
    return typeof window !== 'undefined' ? window.innerWidth >= 1024 : true;
  });
  const [drawerFullscreen, setDrawerFullscreen] = useState(false);
  const [customFloors, setCustomFloors] = useState<CustomFloorSpec[]>(() =>
    loadCustomFloors(),
  );
  const savedFloorOnBoot = useMemo(() => readSavedString(SAVED_FLOOR_KEY), []);
  const [activeFloorKey, setActiveFloorKey] = useState<string>(
    () => savedFloorOnBoot ?? 'BUILDING',
  );
  const userSelectedFloorRef = useRef(savedFloorOnBoot !== null);
  const [savedRunningIds, setSavedRunningIds] = useState<string[]>(() =>
    readSavedStringList(SAVED_RUNNING_ROOMS_KEY),
  );
  const [autoResumeOnBoot, setAutoResumeOnBoot] = useState<boolean>(true);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Sync custom floors, capabilities & auto-resume settings from Engine SQLite (PC <-> Tablet sync!)
  const syncFromEngine = useCallback(async () => {
    try {
      const [serverFloors, settings, caps] = await Promise.all([
        fetchPersistedFloors(),
        fetchEngineSettings(),
        fetchServerCapabilities().catch(() => null),
      ]);
      if (caps) {
        setCapabilities(caps);
      }

      setAutoResumeOnBoot(settings.autoResumeOnBoot);
      setSavedRunningIds(settings.lastRunningRoomIds);
      try {
        window.localStorage.setItem(
          SAVED_RUNNING_ROOMS_KEY,
          JSON.stringify(settings.lastRunningRoomIds),
        );
      } catch {
        // ignore
      }

      const alreadyMigrated = (() => {
        try {
          return window.localStorage.getItem(FLOORS_MIGRATED_KEY) === '1';
        } catch {
          return true;
        }
      })();

      if (serverFloors.length > 0 || alreadyMigrated) {
        const specs: CustomFloorSpec[] = serverFloors.map((f) => ({
          key: f.floorKey,
          cwd: f.cwd,
          label: f.label,
        }));
        setCustomFloors(specs);
        saveCustomFloors(specs);
        try {
          window.localStorage.setItem(FLOORS_MIGRATED_KEY, '1');
        } catch {
          // ignore
        }
      } else {
        const localFloors = loadCustomFloors();
        if (localFloors.length > 0) {
          for (const lf of localFloors) {
            try {
              await upsertPersistedFloor(lf.cwd, lf.label, lf.key);
            } catch {
              // ignore individual migration error
            }
          }
        }
        try {
          window.localStorage.setItem(FLOORS_MIGRATED_KEY, '1');
        } catch {
          // ignore
        }
      }
    } catch {
      // Non-fatal: continue with cached localStorage values when offline
    }
  }, []);

  useEffect(() => {
    if (status !== 'connected') return;
    void syncFromEngine();
  }, [status, reconnectCount, syncFromEngine]);

  useEffect(() => {
    const onFocus = () => {
      if (status === 'connected') {
        void syncFromEngine();
      }
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [status, syncFromEngine]);

  const handleToggleAutoResume = useCallback(async () => {
    const next = !autoResumeOnBoot;
    setAutoResumeOnBoot(next);
    try {
      const updated = await updateEngineSettings({ autoResumeOnBoot: next });
      setAutoResumeOnBoot(updated.autoResumeOnBoot);
    } catch {
      setAutoResumeOnBoot(!next);
    }
  }, [autoResumeOnBoot]);

  const floors = useMemo(
    () => groupRoomsIntoFloors(rooms, customFloors),
    [rooms, customFloors],
  );

  const existingFloorKeys = useMemo(() => floors.map((f) => f.key), [floors]);

  // Keep activeFloorKey valid:
  // - Single floor => select that floor
  // - Multiple floors => default to 'BUILDING' unless user explicitly picked a valid floor
  useEffect(() => {
    if (floors.length === 0) return;
    if (floors.length === 1) {
      const onlyKey = floors[0]!.key;
      if (activeFloorKey !== onlyKey) {
        setActiveFloorKey(onlyKey);
      }
      return;
    }
    if (activeFloorKey === 'BUILDING') return;
    if (!userSelectedFloorRef.current || !floors.some((f) => f.key === activeFloorKey)) {
      setActiveFloorKey('BUILDING');
    }
  }, [floors, activeFloorKey]);

  const handleSelectFloor = useCallback((floorKey: string) => {
    userSelectedFloorRef.current = true;
    setActiveFloorKey(floorKey);
  }, []);

  const handleFloorAdded = useCallback(
    (spec: CustomFloorSpec, createdRoom?: RoomState) => {
      const canonicalSpec: CustomFloorSpec = {
        key: spec.key ?? (createdRoom?.floorKey || normalizeFloorKey(createdRoom?.cwd || spec.cwd)),
        cwd: createdRoom?.cwd || spec.cwd,
        label: spec.label,
      };
      const key = getFloorSpecKey(canonicalSpec);
      const snapshotBefore: CustomFloorSpec[] = [];
      const seen = new Set<string>();
      // Lock every pre-existing floor (1F, 2F...) in order BEFORE appending the new floor
      for (const fl of floors) {
        if (!seen.has(fl.key)) {
          seen.add(fl.key);
          snapshotBefore.push({ key: fl.key, cwd: fl.cwd, label: fl.label });
        }
      }
      const next: CustomFloorSpec[] = seen.has(key)
        ? snapshotBefore.map((cf) =>
            getFloorSpecKey(cf) === key ? canonicalSpec : cf,
          )
        : [...snapshotBefore, canonicalSpec];

      setCustomFloors(next);
      saveCustomFloors(next);
      // Persist in exact order so SQLite rowid locks 1F, 2F, 3F permanently
      void (async () => {
        for (const item of next) {
          try {
            await upsertPersistedFloor(item.cwd, item.label, item.key);
          } catch {
            // ignore individual persistence failure
          }
        }
      })();
      userSelectedFloorRef.current = true;
      setActiveFloorKey(key);
      if (createdRoom) {
        setSelectedRoomId(createdRoom.roomId);
      }
    },
    [floors],
  );

  const handleRemoveCustomFloor = useCallback(
    async (floorKey: string) => {
      const targetFloor = floors.find((f) => f.key === floorKey);
      if (targetFloor && targetFloor.rooms.length > 0) {
        const runningCnt = targetFloor.rooms.filter(
          (r) => r.process.status === 'RUNNING',
        ).length;
        const runningWarn =
          runningCnt > 0
            ? ` (trong đó có ${runningCnt} tiến trình đang chạy sẽ bị dừng ngay lập tức)`
            : '';
        const ok = window.confirm(
          `Xóa tầng ${targetFloor.floorNumber}F · ${targetFloor.label} cùng toàn bộ ${targetFloor.rooms.length} phòng/terminal${runningWarn}?`,
        );
        if (!ok) return;
        for (const r of targetFloor.rooms) {
          try {
            await deleteRoom(r.roomId);
            if (selectedRoomId === r.roomId) {
              setSelectedRoomId(null);
              setDrawerFullscreen(false);
            }
          } catch (err) {
            reportError(
              err instanceof Error
                ? `Failed to delete room ${r.name}: ${err.message}`
                : `Failed to delete room ${r.name}`,
            );
            return;
          }
        }
      } else if (targetFloor) {
        const ok = window.confirm(
          `Xóa tầng trống ${targetFloor.floorNumber}F · ${targetFloor.label}?`,
        );
        if (!ok) return;
      }
      setCustomFloors((prev) => {
        const next = prev.filter((cf) => getFloorSpecKey(cf) !== floorKey);
        saveCustomFloors(next);
        return next;
      });
      if (activeFloorKey === floorKey) {
        setActiveFloorKey('BUILDING');
      }
      try {
        await deletePersistedFloor(floorKey);
      } catch {
        // ignore if already absent in SQLite
      }
    },
    [floors, selectedRoomId, activeFloorKey, reportError],
  );

  const handleRenameFloor = useCallback(
    (floor: FloorGroup, nextLabel: string) => {
      const trimmed = nextLabel.trim();
      if (!trimmed) return;
      const key = floor.key;
      const next: CustomFloorSpec[] = floors.map((fl) => ({
        key: fl.key,
        cwd: fl.cwd,
        label: fl.key === key ? trimmed : fl.label,
      }));
      setCustomFloors(next);
      saveCustomFloors(next);
      void (async () => {
        for (const item of next) {
          try {
            await upsertPersistedFloor(item.cwd, item.label, item.key);
          } catch {
            // ignore
          }
        }
      })();
    },
    [floors],
  );

  const openCreateModal = useCallback(
    (initialCwd?: string, initialFloorKey?: string) => {
      let resolvedFloorKey = initialFloorKey?.trim() || null;
      let resolvedCwd = initialCwd?.trim() || null;
      if (!resolvedFloorKey && activeFloorKey !== 'BUILDING' && activeFloorKey !== 'ALL') {
        const activeFl = floors.find((fl) => fl.key === activeFloorKey);
        if (activeFl) {
          resolvedFloorKey = activeFl.key;
          if (!resolvedCwd && activeFl.cwd && activeFl.cwd !== 'default') {
            resolvedCwd = activeFl.cwd;
          }
        }
      }
      if (resolvedCwd === 'default') {
        resolvedCwd = null;
      }
      setCreateModalFloorKey(resolvedFloorKey);
      setCreateModalCwd(resolvedCwd);
      setCreateModalOpen(true);
    },
    [activeFloorKey, floors],
  );

  const handleSelectRoom = useCallback(
    (roomId: string) => {
      setSelectedRoomId(roomId);
      const target = rooms.find((r) => r.roomId === roomId);
      if (target) {
        const floorKey = getRoomFloorKey(target);
        if (activeFloorKey !== 'BUILDING' && floorKey !== activeFloorKey) {
          userSelectedFloorRef.current = true;
          setActiveFloorKey(floorKey);
        }
      }
    },
    [rooms, activeFloorKey],
  );
  const [sidebarWidth, setSidebarWidth] = useState(() =>
    readSavedWidth('sas.sidebarWidth', DEFAULT_SIDEBAR_W, 180, 480),
  );
  const [drawerWidth, setDrawerWidth] = useState(() =>
    readSavedWidth('sas.drawerWidth', DEFAULT_DRAWER_W, 300, 1200),
  );
  const [resizingPane, setResizingPane] = useState<'sidebar' | 'drawer' | null>(null);
  const resizeDragRef = useRef<{
    pane: 'sidebar' | 'drawer';
    startX: number;
    startWidth: number;
  } | null>(null);

  const startPaneResize = useCallback(
    (pane: 'sidebar' | 'drawer', e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      resizeDragRef.current = {
        pane,
        startX: e.clientX,
        startWidth: pane === 'sidebar' ? sidebarWidth : drawerWidth,
      };
      setResizingPane(pane);
    },
    [sidebarWidth, drawerWidth],
  );

  const handlePaneResizeMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const drag = resizeDragRef.current;
    if (!drag) return;
    const dx = e.clientX - drag.startX;
    if (drag.pane === 'sidebar') {
      const maxSidebar = Math.min(500, Math.max(260, window.innerWidth - 420));
      const next = Math.round(Math.min(maxSidebar, Math.max(180, drag.startWidth + dx)));
      setSidebarWidth(next);
    } else {
      const maxDrawer = Math.max(380, Math.round(window.innerWidth * 0.82));
      const next = Math.round(Math.min(maxDrawer, Math.max(300, drag.startWidth - dx)));
      setDrawerWidth(next);
    }
  }, []);

  const endPaneResize = useCallback(() => {
    const drag = resizeDragRef.current;
    if (!drag) return;
    resizeDragRef.current = null;
    setResizingPane(null);
    try {
      window.localStorage.setItem('sas.sidebarWidth', String(sidebarWidth));
      window.localStorage.setItem('sas.drawerWidth', String(drawerWidth));
    } catch {
      // Ignore storage errors
    }
    window.dispatchEvent(new Event('resize'));
  }, [sidebarWidth, drawerWidth]);

  // 1-second clock for truthful elapsed duration labels
  useEffect(() => {
    const id = window.setInterval(() => {
      if (!document.hidden) {
        setNowMs(Date.now());
      }
    }, 1000);
    return () => window.clearInterval(id);
  }, []);

  // Close drawer with Escape key when modal is not open
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.key === 'Escape' &&
        !createModalOpen &&
        !addFloorModalOpen &&
        selectedRoomId !== null
      ) {
        setSelectedRoomId(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedRoomId, createModalOpen, addFloorModalOpen]);

  // Auto-dismiss transient error toast popup after 5.5 seconds (keyed to lastErrorId so 1s clock ticks never reset it!)
  useEffect(() => {
    if (!lastError) return;
    const timer = window.setTimeout(() => {
      clearError();
    }, 5500);
    return () => window.clearTimeout(timer);
  }, [lastErrorId, lastError, clearError]);

  // Persist activeFloorKey & selectedRoomId across reloads/restarts
  useEffect(() => {
    try {
      window.localStorage.setItem(SAVED_FLOOR_KEY, activeFloorKey);
    } catch {
      // ignore
    }
  }, [activeFloorKey]);

  useEffect(() => {
    try {
      if (selectedRoomId) {
        window.localStorage.setItem(SAVED_ROOM_KEY, selectedRoomId);
      } else {
        window.localStorage.removeItem(SAVED_ROOM_KEY);
      }
    } catch {
      // ignore
    }
  }, [selectedRoomId]);

  // Remember which rooms are actively running so we can 1-click resume after restart
  const lastSavedRunningKeyRef = useRef<string>(savedRunningIds.join(','));
  useEffect(() => {
    if (rooms.length === 0) return;
    const currentlyRunning = rooms
      .filter((r) => r.process.status === 'RUNNING')
      .map((r) => r.roomId);
    const nextKey = currentlyRunning.join(',');
    if (currentlyRunning.length > 0 && nextKey !== lastSavedRunningKeyRef.current) {
      lastSavedRunningKeyRef.current = nextKey;
      setSavedRunningIds(currentlyRunning);
      try {
        window.localStorage.setItem(
          SAVED_RUNNING_ROOMS_KEY,
          JSON.stringify(currentlyRunning),
        );
      } catch {
        // ignore
      }
    }
    // Clear stale selectedRoomId if that room was deleted
    if (selectedRoomId && !rooms.some((r) => r.roomId === selectedRoomId)) {
      setSelectedRoomId(null);
    }
  }, [rooms, selectedRoomId]);

  const resumableRooms = useMemo(() => {
    const savedSet = new Set(savedRunningIds);
    return rooms.filter(
      (r) =>
        r.process.status !== 'RUNNING' &&
        (r.statusReason === 'engine-restart-interrupted' || savedSet.has(r.roomId)),
    );
  }, [rooms, savedRunningIds]);

  const handleResumePreviousSessions = useCallback(() => {
    for (const room of resumableRooms) {
      sendCommand({
        type: 'room.start',
        roomId: room.roomId,
        payload: {
          profileId: defaultProfileForRoom(room),
          expectedVersion: room.version,
        },
      });
    }
  }, [resumableRooms, sendCommand]);

  const selectedRoom = selectedRoomId
    ? rooms.find((r) => r.roomId === selectedRoomId) ?? null
    : null;

  const workingCount = rooms.filter((r) => r.status === 'WORKING').length;
  const waitingCount = rooms.filter((r) => r.status === 'WAITING_INPUT').length;
  const idleCount = rooms.filter((r) => r.status === 'IDLE').length;

  const handleStart = (room: RoomState) => {
    sendCommand({
      type: 'room.start',
      roomId: room.roomId,
      payload: {
        profileId: defaultProfileForRoom(room),
        expectedVersion: room.version,
      },
    });
  };

  const handleStop = (room: RoomState) => {
    if (!room.runId) return;
    sendCommand({
      type: 'room.stop',
      roomId: room.roomId,
      runId: room.runId,
      payload: {
        expectedVersion: room.version,
      },
    });
  };

  const handleRestart = (room: RoomState) => {
    sendCommand({
      type: 'room.restart',
      roomId: room.roomId,
      runId: room.runId,
      payload: {
        profileId: defaultProfileForRoom(room),
        expectedVersion: room.version,
      },
    });
  };

  const handlePromptOption = (room: RoomState, option: string) => {
    if (!room.runId || !room.pendingInput) return;
    sendCommand({
      type: 'prompt.respond',
      roomId: room.roomId,
      runId: room.runId,
      payload: {
        promptId: room.pendingInput.id,
        option,
        expectedVersion: room.version,
      },
    });
  };

  const handleLaunchedOrCreatedRoom = (room: RoomState) => {
    const floorKey = getRoomFloorKey(room);
    userSelectedFloorRef.current = true;
    setActiveFloorKey(floorKey);
    setSelectedRoomId(room.roomId);
  };

  const toggleSidebar = useCallback(() => {
    if (typeof window !== 'undefined' && window.innerWidth <= 780) {
      setNarrowView((prev) => (prev === 'office' ? 'list' : 'office'));
      window.setTimeout(() => window.dispatchEvent(new Event('resize')), 60);
      return;
    }
    setSidebarOpen((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem('sas.sidebarOpen', next ? '1' : '0');
      } catch {
        // ignore
      }
      window.setTimeout(() => window.dispatchEvent(new Event('resize')), 60);
      return next;
    });
  }, []);

  const toggleDrawerFullscreen = useCallback(() => {
    setDrawerFullscreen((prev) => {
      const next = !prev;
      window.setTimeout(() => window.dispatchEvent(new Event('resize')), 60);
      return next;
    });
  }, []);

  const handleRoomDeleted = (roomId: string) => {
    if (selectedRoomId === roomId) {
      setSelectedRoomId(null);
      setDrawerFullscreen(false);
    }
  };

  return (
    <div
      className={`app-shell ${selectedRoom ? 'has-drawer' : 'overview-mode'} ${drawerFullscreen && selectedRoom ? 'app-fullscreen-terminal' : ''}`}
    >
      <header className="top-bar">
        <div className="top-bar-left">
          <button
            type="button"
            className={`btn-sidebar-toggle ${sidebarOpen ? 'active' : ''}`}
            onClick={toggleSidebar}
            aria-label="Toggle rooms sidebar"
            title={sidebarOpen ? 'Hide rooms sidebar' : 'Show rooms sidebar'}
            data-testid="btn-toggle-sidebar"
          >
            ☰
          </button>
          <div className="brand">
            <strong>Spatial Office</strong>
            <span className="subtitle">
              {capabilities?.isWindows ? 'Windows · 3D Terminal Workspace' : '3D Terminal & AI Workspace'}
            </span>
          </div>
        </div>

        <div className="metrics" aria-label="Office status summary">
          <span className="metric-chip" data-testid="count-total">
            Rooms: <strong>{rooms.length}</strong>
          </span>
          <span className="metric-chip metric-working" data-testid="count-working">
            Working: <strong>{workingCount}</strong>
          </span>
          <span
            className={`metric-chip metric-waiting ${waitingCount > 0 ? 'has-waiting' : ''}`}
            data-testid="count-waiting"
          >
            Waiting: <strong>{waitingCount}</strong>
          </span>
          <span className="metric-chip metric-idle" data-testid="count-idle">
            Idle: <strong>{idleCount}</strong>
          </span>
          {status === 'connected' && (
            <button
              type="button"
              className={`btn-auto-resume ${autoResumeOnBoot ? 'on' : 'off'}`}
              onClick={() => void handleToggleAutoResume()}
              title={
                autoResumeOnBoot
                  ? 'Auto-Resume ON: Engine automatically restarts running rooms on next launch (click to disable)'
                  : 'Auto-Resume OFF: Rooms stay stopped on Engine restart until you click Resume (click to enable)'
              }
              data-testid="btn-toggle-auto-resume"
              data-enabled={autoResumeOnBoot ? 'true' : 'false'}
            >
              Auto-Resume: {autoResumeOnBoot ? 'ON' : 'OFF'}
            </button>
          )}
          {resumableRooms.length > 0 && status === 'connected' && (
            <button
              type="button"
              className="btn-resume-sessions"
              onClick={handleResumePreviousSessions}
              title={`Resume ${resumableRooms.length} room(s) from previous session`}
              data-testid="btn-resume-sessions"
            >
              ↻ Resume ({resumableRooms.length})
            </button>
          )}
          <span className={`conn-badge conn-${status}`} data-testid="connection-status">
            {status.toUpperCase()}
          </span>
          {engineInstanceId && <span className="instance-id">{engineInstanceId}</span>}
        </div>
      </header>

      {lastError && (
        <div className="error-banner error-toast" role="alert" data-testid="error-banner">
          <span className="error-toast-icon" aria-hidden="true">⚠</span>
          <span className="error-toast-msg">{lastError}</span>
          <button
            type="button"
            className="error-toast-close"
            onClick={clearError}
            aria-label="Dismiss notification"
            title="Dismiss"
          >
            ×
          </button>
        </div>
      )}

      <div className="narrow-tabs" role="tablist" aria-label="Mobile view switcher">
            <button
              type="button"
              role="tab"
              aria-selected={narrowView === 'office'}
              className={narrowView === 'office' ? 'active' : ''}
              onClick={() => setNarrowView('office')}
              data-testid="tab-narrow-office"
            >
              Spatial Office
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={narrowView === 'list'}
              className={narrowView === 'list' ? 'active' : ''}
              onClick={() => setNarrowView('list')}
              data-testid="tab-narrow-list"
            >
              Rooms ({rooms.length})
            </button>
          </div>

          <div
            className={`workspace-layout narrow-show-${narrowView} ${resizingPane ? 'is-resizing' : ''} ${sidebarOpen ? '' : 'sidebar-collapsed'} ${drawerFullscreen && selectedRoom ? 'has-fullscreen-drawer' : ''}`}
            style={
              {
                '--sidebar-width': `${sidebarWidth}px`,
                '--drawer-width': `${drawerWidth}px`,
              } as React.CSSProperties
            }
          >
            <RoomListSidebar
              rooms={rooms}
              floors={floors}
              activeFloorKey={activeFloorKey}
              selectedRoomId={selectedRoomId}
              onSelectRoom={handleSelectRoom}
              onSelectFloor={handleSelectFloor}
              onOpenCreateRoom={openCreateModal}
              onOpenAddFloor={() => setAddFloorModalOpen(true)}
              onRenameFloor={handleRenameFloor}
              onRemoveCustomFloor={handleRemoveCustomFloor}
              nowMs={nowMs}
            />

            <div
              className={`pane-resizer pane-resizer-sidebar ${resizingPane === 'sidebar' ? 'active' : ''}`}
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize room sidebar"
              title="Drag to resize sidebar (double-click to reset)"
              data-testid="resizer-sidebar"
              onPointerDown={(e) => startPaneResize('sidebar', e)}
              onPointerMove={handlePaneResizeMove}
              onPointerUp={endPaneResize}
              onPointerCancel={endPaneResize}
              onDoubleClick={() => {
                setSidebarWidth(DEFAULT_SIDEBAR_W);
                try {
                  window.localStorage.setItem('sas.sidebarWidth', String(DEFAULT_SIDEBAR_W));
                } catch {}
                window.dispatchEvent(new Event('resize'));
              }}
            />

            <main className="spatial-main">
              <SpatialOfficeCanvas
                rooms={rooms}
                selectedRoomId={selectedRoomId}
                onSelectRoom={handleSelectRoom}
                nowMs={nowMs}
                connectionStatus={status}
                floors={floors}
                activeFloorKey={activeFloorKey}
                paused={drawerFullscreen}
                onSelectFloor={handleSelectFloor}
                onAddFloor={() => setAddFloorModalOpen(true)}
                onAddRoomToFloor={(cwd, floorKey) => openCreateModal(cwd, floorKey)}
              />
            </main>

            {selectedRoom && (
              <>
                <div
                  className={`pane-resizer ${resizingPane === 'drawer' ? 'active' : ''}`}
                  role="separator"
                  aria-orientation="vertical"
                  aria-label="Resize room detail drawer"
                  title="Drag to resize terminal drawer (double-click to reset)"
                  data-testid="resizer-drawer"
                  onPointerDown={(e) => startPaneResize('drawer', e)}
                  onPointerMove={handlePaneResizeMove}
                  onPointerUp={endPaneResize}
                  onPointerCancel={endPaneResize}
                  onDoubleClick={() => {
                    setDrawerWidth(DEFAULT_DRAWER_W);
                    try {
                      window.localStorage.setItem('sas.drawerWidth', String(DEFAULT_DRAWER_W));
                    } catch {}
                    window.dispatchEvent(new Event('resize'));
                  }}
                />
                <RoomDrawer
                  room={selectedRoom}
                  floors={floors}
                  capabilities={capabilities}
                  connectionStatus={status}
                  reconnectCount={reconnectCount}
                  nowMs={nowMs}
                  isFullscreen={drawerFullscreen}
                  onToggleFullscreen={toggleDrawerFullscreen}
                  onClose={() => {
                    setSelectedRoomId(null);
                    setDrawerFullscreen(false);
                  }}
                  onStart={handleStart}
                  onStop={handleStop}
                  onRestart={handleRestart}
                  onPromptOption={handlePromptOption}
                  onRoomDeleted={handleRoomDeleted}
                  onRoomMovedFloor={(nextFloorKey) => {
                    if (activeFloorKey !== 'BUILDING') {
                      userSelectedFloorRef.current = true;
                      setActiveFloorKey(nextFloorKey);
                    }
                  }}
                  sendCommand={sendCommand}
                  registerTerminalHandlers={registerTerminalHandlers}
                />
              </>
            )}
          </div>

      <CreateRoomModal
        isOpen={createModalOpen}
        initialFloorKey={createModalFloorKey}
        initialCwd={createModalCwd}
        floors={floors}
        capabilities={capabilities}
        onClose={() => setCreateModalOpen(false)}
        onCreated={handleLaunchedOrCreatedRoom}
      />

      <AddFloorModal
        isOpen={addFloorModalOpen}
        existingFloorKeys={existingFloorKeys}
        capabilities={capabilities}
        onClose={() => setAddFloorModalOpen(false)}
        onFloorAdded={handleFloorAdded}
      />
    </div>
  );
}
