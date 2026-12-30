import { useEffect, useRef } from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import {
  MAX_TERMINAL_COLS,
  MAX_TERMINAL_ROWS,
  MIN_TERMINAL_COLS,
  MIN_TERMINAL_ROWS,
} from '@spatial-office/protocol';
import type {
  CommandWithoutEnvelope,
  ConnectionStatus,
  TerminalEventHandlers,
} from '../hooks/useEngineConnection';

interface TerminalPaneProps {
  roomId: string;
  runId: string | null;
  isRunning: boolean;
  connectionStatus: ConnectionStatus;
  reconnectCount: number;
  sendCommand: (cmd: CommandWithoutEnvelope) => string | null;
  registerTerminalHandlers: (
    roomId: string,
    handlers: TerminalEventHandlers,
  ) => () => void;
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.floor(val)));
}

export function TerminalPane({
  roomId,
  runId,
  isRunning,
  connectionStatus,
  reconnectCount,
  sendCommand,
  registerTerminalHandlers,
}: TerminalPaneProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const lastSeqRef = useRef<number>(0);
  const activeRunRef = useRef<string | null>(runId);
  const isRunningRef = useRef<boolean>(isRunning);
  const connStatusRef = useRef<ConnectionStatus>(connectionStatus);
  const hadOutputInRunRef = useRef<boolean>(false);
  const wasRunningRef = useRef<boolean>(false);
  activeRunRef.current = runId;
  isRunningRef.current = isRunning;
  connStatusRef.current = connectionStatus;

  // Mount xterm.js instance once with Termux / modern terminal ANSI 16-color palette
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: 'block',
      fontSize: 13.5,
      lineHeight: 1.25,
      fontFamily:
        "'JetBrains Mono', 'Fira Code', 'Cascadia Code', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
      theme: {
        background: '#0b0f17',
        foreground: '#e6edf3',
        cursor: '#4ade80',
        cursorAccent: '#0b0f17',
        selectionBackground: 'rgba(96, 165, 250, 0.35)',
        black: '#1e2430',
        red: '#f87171',
        green: '#4ade80',
        yellow: '#fbbf24',
        blue: '#60a5fa',
        magenta: '#c084fc',
        cyan: '#22d3ee',
        white: '#e2e8f0',
        brightBlack: '#64748b',
        brightRed: '#fca5a5',
        brightGreen: '#86efac',
        brightYellow: '#fde047',
        brightBlue: '#93c5fd',
        brightMagenta: '#d8b4fe',
        brightCyan: '#67e8f9',
        brightWhite: '#f8fafc',
      },
      scrollback: 5000,
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(el);
    fitAddon.fit();

    termRef.current = term;
    fitRef.current = fitAddon;

    const syncScrollAttrs = () => {
      const buf = term.buffer.active;
      el.dataset.viewportY = String(buf.viewportY);
      el.dataset.baseY = String(buf.baseY);
      el.dataset.bufferType = buf.type;
    };
    syncScrollAttrs();
    const scrollDisposable = term.onScroll(syncScrollAttrs);
    const writeParsedDisposable = term.onWriteParsed(syncScrollAttrs);

    const inputDisposable = term.onData((data) => {
      const currentRun = activeRunRef.current;
      if (!currentRun || !isRunningRef.current) return;
      sendCommand({
        type: 'terminal.input',
        roomId,
        runId: currentRun,
        payload: { data },
      });
    });

    let resizeTimer: number | null = null;
    let lastSentCols = 0;
    let lastSentRows = 0;

    const sendFitResize = () => {
      if (!fitRef.current || !termRef.current) return;
      try {
        fitRef.current.fit();
      } catch {
        return;
      }
      const currentRun = activeRunRef.current;
      if (!currentRun || !isRunningRef.current || connStatusRef.current !== 'connected') return;
      const cols = clamp(termRef.current.cols, MIN_TERMINAL_COLS, MAX_TERMINAL_COLS);
      const rows = clamp(termRef.current.rows, MIN_TERMINAL_ROWS, MAX_TERMINAL_ROWS);
      if (cols === lastSentCols && rows === lastSentRows) return;
      lastSentCols = cols;
      lastSentRows = rows;
      sendCommand({
        type: 'terminal.resize',
        roomId,
        runId: currentRun,
        payload: { cols, rows },
      });
    };

    const scheduleFit = () => {
      if (resizeTimer !== null) {
        window.clearTimeout(resizeTimer);
      }
      resizeTimer = window.setTimeout(() => {
        resizeTimer = null;
        sendFitResize();
      }, 120);
    };

    const resizeObserver = new ResizeObserver(scheduleFit);
    resizeObserver.observe(el);
    window.addEventListener('resize', scheduleFit);
    window.addEventListener('orientationchange', scheduleFit);
    const vv = window.visualViewport;
    vv?.addEventListener('resize', scheduleFit);

    // Native tablet touch-swipe scrolling for BOTH normal scrollback AND TUI chat apps
    // (claude, gemini, codex, tmux) that rely on xterm.js WheelEvent -> SGR mouse wheel.
    let touchActive = false;
    let touchScrolling = false;
    let startX = 0;
    let startY = 0;
    let lastY = 0;
    let lastClientX = 0;
    let lastClientY = 0;
    let lastTime = 0;
    let velocityY = 0;
    let accumPx = 0;
    let momentumRaf: number | null = null;

    const cancelMomentum = () => {
      if (momentumRaf !== null) {
        window.cancelAnimationFrame(momentumRaf);
        momentumRaf = null;
      }
    };

    const applyTouchScroll = (deltaPx: number, clientX: number, clientY: number) => {
      if (!termRef.current) return;
      accumPx += deltaPx;
      const t = termRef.current;
      const useWheel =
        t.modes.mouseTrackingMode !== 'none' || t.buffer.active.type === 'alternate';

      if (useWheel) {
        const WHEEL_STEP_PX = 24;
        const target = el.querySelector('.xterm-screen') ?? t.element ?? el;
        while (Math.abs(accumPx) >= WHEEL_STEP_PX) {
          const dir = accumPx > 0 ? -1 : 1;
          accumPx += dir * WHEEL_STEP_PX;
          target.dispatchEvent(
            new WheelEvent('wheel', {
              deltaY: dir * 100,
              deltaMode: WheelEvent.DOM_DELTA_PIXEL,
              clientX,
              clientY,
              bubbles: true,
              cancelable: true,
            }),
          );
        }
      } else {
        const LINE_STEP_PX = 18;
        const lines = Math.trunc(accumPx / LINE_STEP_PX);
        if (lines !== 0) {
          accumPx -= lines * LINE_STEP_PX;
          t.scrollLines(-lines);
        }
      }
    };

    const onTouchStart = (e: TouchEvent) => {
      cancelMomentum();
      if (e.touches.length !== 1) {
        touchActive = false;
        touchScrolling = false;
        return;
      }
      const touch = e.touches[0]!;
      touchActive = true;
      touchScrolling = false;
      startX = touch.clientX;
      startY = touch.clientY;
      lastY = touch.clientY;
      lastClientX = touch.clientX;
      lastClientY = touch.clientY;
      lastTime = performance.now();
      velocityY = 0;
      accumPx = 0;
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!touchActive || e.touches.length !== 1) return;
      const touch = e.touches[0]!;
      const totalDx = touch.clientX - startX;
      const totalDy = touch.clientY - startY;

      if (!touchScrolling) {
        if (Math.abs(totalDy) < 8 && Math.abs(totalDx) < 8) {
          return;
        }
        if (Math.abs(totalDy) >= Math.abs(totalDx)) {
          touchScrolling = true;
        } else {
          touchActive = false;
          return;
        }
      }

      e.preventDefault();
      const now = performance.now();
      const dy = touch.clientY - lastY;
      const dt = Math.max(1, now - lastTime);
      velocityY = 0.6 * (dy / dt) + 0.4 * velocityY;
      lastY = touch.clientY;
      lastClientX = touch.clientX;
      lastClientY = touch.clientY;
      lastTime = now;
      applyTouchScroll(dy, touch.clientX, touch.clientY);
    };

    const onTouchEnd = () => {
      if (!touchActive) return;
      const wasScrolling = touchScrolling;
      touchActive = false;
      touchScrolling = false;
      if (!wasScrolling) return;

      let v = Math.max(-3.5, Math.min(3.5, velocityY));
      if (Math.abs(v) < 0.25) return;
      let prevTs = performance.now();
      const glide = (ts: number) => {
        const dt = Math.min(32, Math.max(1, ts - prevTs));
        prevTs = ts;
        applyTouchScroll(v * dt, lastClientX, lastClientY);
        v *= Math.pow(0.9, dt / 16);
        if (Math.abs(v) >= 0.08) {
          momentumRaf = window.requestAnimationFrame(glide);
        } else {
          momentumRaf = null;
        }
      };
      momentumRaf = window.requestAnimationFrame(glide);
    };

    el.addEventListener('touchstart', onTouchStart, { passive: true, capture: true });
    el.addEventListener('touchmove', onTouchMove, { passive: false, capture: true });
    el.addEventListener('touchend', onTouchEnd, { passive: true, capture: true });
    el.addEventListener('touchcancel', onTouchEnd, { passive: true, capture: true });

    return () => {
      cancelMomentum();
      el.removeEventListener('touchstart', onTouchStart, true);
      el.removeEventListener('touchmove', onTouchMove, true);
      el.removeEventListener('touchend', onTouchEnd, true);
      el.removeEventListener('touchcancel', onTouchEnd, true);
      if (resizeTimer !== null) {
        window.clearTimeout(resizeTimer);
      }
      resizeObserver.disconnect();
      window.removeEventListener('resize', scheduleFit);
      window.removeEventListener('orientationchange', scheduleFit);
      vv?.removeEventListener('resize', scheduleFit);
      inputDisposable.dispose();
      scrollDisposable.dispose();
      writeParsedDisposable.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [roomId, sendCommand]);

  // Subscribe/unsubscribe terminal stream for the selected room/run
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;

    const unregister = registerTerminalHandlers(roomId, {
      onSnapshot: (msg) => {
        if (msg.runId !== activeRunRef.current) return;
        term.reset();
        if (msg.payload.data) {
          hadOutputInRunRef.current = true;
          term.write(msg.payload.data);
        }
        lastSeqRef.current = msg.payload.throughSeq;
      },
      onOutput: (msg) => {
        if (msg.runId !== activeRunRef.current) return;
        if (msg.payload.outputSeq <= lastSeqRef.current) return;
        lastSeqRef.current = msg.payload.outputSeq;
        if (msg.payload.data) {
          hadOutputInRunRef.current = true;
        }
        term.write(msg.payload.data);
      },
      onGap: (msg) => {
        if (msg.runId !== activeRunRef.current || !isRunningRef.current) return;
        sendCommand({
          type: 'terminal.subscribe',
          roomId,
          runId: msg.runId,
          payload: {},
        });
      },
    });

    if (connectionStatus === 'connected' && runId && isRunning) {
      wasRunningRef.current = true;
      hadOutputInRunRef.current = false;
      lastSeqRef.current = 0;
      term.reset();
      sendCommand({
        type: 'terminal.subscribe',
        roomId,
        runId,
        payload: {},
      });

      if (fitRef.current) {
        try {
          fitRef.current.fit();
          const cols = clamp(term.cols, MIN_TERMINAL_COLS, MAX_TERMINAL_COLS);
          const rows = clamp(term.rows, MIN_TERMINAL_ROWS, MAX_TERMINAL_ROWS);
          sendCommand({
            type: 'terminal.resize',
            roomId,
            runId,
            payload: { cols, rows },
          });
        } catch {
          // ignore fit race
        }
      }
    } else if (!isRunning) {
      if (wasRunningRef.current && hadOutputInRunRef.current) {
        // Preserve crash/exit scrollback so user can read why the session exited
        term.writeln(
          '\r\n\x1b[90m[Session exited — press Start above to launch a new session]\x1b[0m',
        );
      } else {
        term.reset();
        term.writeln(
          '\x1b[90m[Terminal stopped — press Start above to launch interactive session]\x1b[0m',
        );
      }
      wasRunningRef.current = false;
    }

    return () => {
      unregister();
      if (connectionStatus === 'connected' && isRunning) {
        sendCommand({
          type: 'terminal.unsubscribe',
          roomId,
          payload: {},
        });
      }
    };
  }, [roomId, runId, isRunning, connectionStatus, reconnectCount, registerTerminalHandlers, sendCommand]);

  return (
    <div
      ref={containerRef}
      className="terminal-container"
      data-testid="xterm-container"
      aria-label={`Terminal for room ${roomId}`}
    />
  );
}
