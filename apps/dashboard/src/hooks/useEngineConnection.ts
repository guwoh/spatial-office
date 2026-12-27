import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  PROTOCOL_VERSION,
  applyRoomPatch,
  type ClientCommand,
  type RoomState,
  type ServerMessage,
} from '@spatial-office/protocol';

export type ConnectionStatus =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected';

export interface TerminalEventHandlers {
  onSnapshot: (msg: Extract<ServerMessage, { type: 'terminal.snapshot' }>) => void;
  onOutput: (msg: Extract<ServerMessage, { type: 'terminal.output' }>) => void;
  onGap: (msg: Extract<ServerMessage, { type: 'terminal.gap' }>) => void;
}

export type CommandWithoutEnvelope =
  | Omit<Extract<ClientCommand, { type: 'room.start' }>, 'protocolVersion' | 'requestId'>
  | Omit<Extract<ClientCommand, { type: 'room.stop' }>, 'protocolVersion' | 'requestId'>
  | Omit<Extract<ClientCommand, { type: 'room.restart' }>, 'protocolVersion' | 'requestId'>
  | Omit<Extract<ClientCommand, { type: 'terminal.subscribe' }>, 'protocolVersion' | 'requestId'>
  | Omit<Extract<ClientCommand, { type: 'terminal.unsubscribe' }>, 'protocolVersion' | 'requestId'>
  | Omit<Extract<ClientCommand, { type: 'terminal.input' }>, 'protocolVersion' | 'requestId'>
  | Omit<Extract<ClientCommand, { type: 'terminal.resize' }>, 'protocolVersion' | 'requestId'>
  | Omit<Extract<ClientCommand, { type: 'prompt.respond' }>, 'protocolVersion' | 'requestId'>
  | Omit<Extract<ClientCommand, { type: 'engine.resync' }>, 'protocolVersion' | 'requestId'>;

interface BootstrapResponse {
  ok: boolean;
  token?: string;
  engineInstanceId?: string;
}

export function useEngineConnection() {
  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const [roomsMap, setRoomsMap] = useState<Record<string, RoomState>>({});
  const roomsMapRef = useRef<Record<string, RoomState>>({});
  roomsMapRef.current = roomsMap;
  const [engineInstanceId, setEngineInstanceId] = useState<string | null>(null);
  const [errorState, setErrorState] = useState<{ id: number; message: string } | null>(null);
  const errorIdRef = useRef(0);
  const [reconnectCount, setReconnectCount] = useState(0);

  const reportError = useCallback((message: string) => {
    errorIdRef.current += 1;
    setErrorState({ id: errorIdRef.current, message });
  }, []);

  const clearError = useCallback(() => {
    setErrorState(null);
  }, []);

  const wsRef = useRef<WebSocket | null>(null);
  const reqCounterRef = useRef(0);
  const lastSequenceRef = useRef(0);
  const instanceIdRef = useRef<string | null>(null);
  const terminalHandlersRef = useRef<Map<string, TerminalEventHandlers>>(new Map());
  const reconnectTimerRef = useRef<number | null>(null);
  const disposedRef = useRef(false);

  const sendCommand = useCallback((cmd: CommandWithoutEnvelope): string | null => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      reportError('Engine WebSocket is not connected');
      return null;
    }
    reqCounterRef.current += 1;
    const requestId = `req-${Date.now()}-${reqCounterRef.current}`;
    const full = {
      ...cmd,
      protocolVersion: PROTOCOL_VERSION,
      requestId,
    } as ClientCommand;
    ws.send(JSON.stringify(full));
    return requestId;
  }, [reportError]);

  const registerTerminalHandlers = useCallback(
    (roomId: string, handlers: TerminalEventHandlers): (() => void) => {
      terminalHandlersRef.current.set(roomId, handlers);
      return () => {
        if (terminalHandlersRef.current.get(roomId) === handlers) {
          terminalHandlersRef.current.delete(roomId);
        }
      };
    },
    [],
  );

  useEffect(() => {
    disposedRef.current = false;
    let attempt = 0;

    const connect = async () => {
      if (disposedRef.current) return;
      setStatus(attempt === 0 ? 'connecting' : 'reconnecting');

      let token: string;
      try {
        const res = await fetch('/api/auth/bootstrap', {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
        });
        if (!res.ok) {
          throw new Error(`Auth bootstrap failed (${res.status})`);
        }
        const data = (await res.json()) as BootstrapResponse;
        if (!data.ok || !data.token) {
          throw new Error('Auth bootstrap returned no token');
        }
        token = data.token;
      } catch (err) {
        if (disposedRef.current) return;
        setStatus('disconnected');
        reportError(err instanceof Error ? err.message : 'Failed to bootstrap session');
        scheduleReconnect();
        return;
      }

      if (disposedRef.current) return;

      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${proto}//${window.location.host}/ws`;
      const ws = new WebSocket(wsUrl, ['spatial-office.v1', `auth.${token}`]);
      wsRef.current = ws;

      ws.onopen = () => {
        if (disposedRef.current) {
          ws.close();
          return;
        }
        const wasReconnect = attempt > 0;
        attempt = 0;
        setStatus('connected');
        clearError();
        if (wasReconnect) {
          setReconnectCount((c) => c + 1);
        }
      };

      ws.onmessage = (event) => {
        if (typeof event.data !== 'string') return;
        let msg: ServerMessage;
        try {
          msg = JSON.parse(event.data) as ServerMessage;
        } catch {
          return;
        }

        switch (msg.type) {
          case 'engine.snapshot': {
            instanceIdRef.current = msg.engineInstanceId;
            setEngineInstanceId(msg.engineInstanceId);
            lastSequenceRef.current = msg.payload.baselineSequence;
            const nextMap: Record<string, RoomState> = {};
            for (const room of msg.payload.rooms) {
              nextMap[room.roomId] = room;
            }
            setRoomsMap(nextMap);
            break;
          }

          case 'room.created': {
            lastSequenceRef.current = msg.sequence;
            setRoomsMap((prev) => ({
              ...prev,
              [msg.payload.room.roomId]: msg.payload.room,
            }));
            break;
          }

          case 'room.removed': {
            lastSequenceRef.current = msg.sequence;
            setRoomsMap((prev) => {
              const copy = { ...prev };
              delete copy[msg.payload.roomId];
              return copy;
            });
            break;
          }

          case 'room.patch': {
            if (
              instanceIdRef.current &&
              msg.engineInstanceId !== instanceIdRef.current
            ) {
              sendCommand({ type: 'engine.resync', payload: {} });
              return;
            }
            lastSequenceRef.current = msg.sequence;
            const current = roomsMapRef.current[msg.roomId];
            if (!current || current.version !== msg.payload.baseVersion) {
              sendCommand({
                type: 'engine.resync',
                payload: { lastSequence: lastSequenceRef.current },
              });
              break;
            }
            try {
              const updated = applyRoomPatch(current, msg.payload);
              setRoomsMap((prev) => ({
                ...prev,
                [msg.roomId]: updated,
              }));
            } catch {
              sendCommand({
                type: 'engine.resync',
                payload: { lastSequence: lastSequenceRef.current },
              });
            }
            break;
          }

          case 'command.result': {
            lastSequenceRef.current = msg.sequence;
            if (!msg.payload.ok) {
              reportError(`${msg.payload.code}: ${msg.payload.message}`);
            }
            break;
          }

          case 'terminal.snapshot': {
            terminalHandlersRef.current.get(msg.roomId)?.onSnapshot(msg);
            break;
          }

          case 'terminal.output': {
            terminalHandlersRef.current.get(msg.roomId)?.onOutput(msg);
            break;
          }

          case 'terminal.gap': {
            terminalHandlersRef.current.get(msg.roomId)?.onGap(msg);
            break;
          }

          case 'engine.heartbeat':
          case 'mission.patch':
            lastSequenceRef.current = msg.sequence;
            break;
        }
      };

      ws.onclose = () => {
        if (wsRef.current === ws) {
          wsRef.current = null;
        }
        if (disposedRef.current) return;
        setStatus('disconnected');
        scheduleReconnect();
      };

      ws.onerror = () => {
        // onclose will handle reconnect
      };
    };

    const scheduleReconnect = () => {
      if (disposedRef.current) return;
      attempt += 1;
      const delayMs = Math.min(500 * Math.pow(2, Math.min(attempt - 1, 3)), 4000);
      reconnectTimerRef.current = window.setTimeout(() => {
        void connect();
      }, delayMs);
    };

    void connect();

    return () => {
      disposedRef.current = true;
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
      }
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [sendCommand, reportError, clearError]);

  const rooms = useMemo(
    () =>
      Object.values(roomsMap).sort((a, b) => a.roomId.localeCompare(b.roomId)),
    [roomsMap],
  );

  return {
    status,
    rooms,
    roomsMap,
    engineInstanceId,
    lastError: errorState?.message ?? null,
    lastErrorId: errorState?.id ?? 0,
    clearError,
    reportError,
    reconnectCount,
    sendCommand,
    registerTerminalHandlers,
  };
}
