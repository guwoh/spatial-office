/**
 * StreamNormalizer converts raw merged PTY output into clean logical lines
 * for deterministic adapter parsing while leaving the raw ANSI stream untouched
 * for xterm.js display.
 *
 * Handles:
 * - Arbitrary chunk splits across lines and escape sequences
 * - ANSI CSI, OSC, and 2-byte ESC sequences
 * - Carriage-return (\r) redraw overwrites
 * - Backspace (\b) edits
 * - Partial line buffering with bounded max line length
 */

// Matches complete CSI, OSC (BEL or ST terminated), and simple ESC sequences
const ANSI_COMPLETE_RE =
  // eslint-disable-next-line no-control-regex
  /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()][A-Z0-9]|[@-Z\\-_])/g;

// Matches an incomplete ESC sequence at the very end of a chunk
const ANSI_TRAILING_PARTIAL_RE =
  // eslint-disable-next-line no-control-regex
  /\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*)?$/;

export interface StreamNormalizerOptions {
  maxLineLength?: number;
}

export class StreamNormalizer {
  private readonly maxLineLength: number;
  private pendingEscape = '';
  private currentLine = '';
  private carriageReturnPending = false;

  constructor(options: StreamNormalizerOptions = {}) {
    this.maxLineLength = options.maxLineLength ?? 8192;
  }

  /**
   * Ingest a raw PTY chunk and return zero or more completed normalized lines.
   */
  ingest(chunk: string): string[] {
    if (!chunk) return [];

    let data = this.pendingEscape + chunk;
    this.pendingEscape = '';

    // Hold back an incomplete trailing ANSI escape sequence for the next chunk
    const trailingMatch = ANSI_TRAILING_PARTIAL_RE.exec(data);
    if (trailingMatch && trailingMatch.index !== undefined) {
      const candidate = trailingMatch[0];
      // Only hold if it does not already match a complete sequence
      ANSI_COMPLETE_RE.lastIndex = 0;
      if (!ANSI_COMPLETE_RE.test(candidate)) {
        this.pendingEscape = candidate;
        data = data.slice(0, trailingMatch.index);
      }
    }

    // Strip all complete ANSI escape sequences
    const stripped = data.replace(ANSI_COMPLETE_RE, '');

    const completedLines: string[] = [];
    for (let i = 0; i < stripped.length; i += 1) {
      const ch = stripped[i];
      if (ch === '\n') {
        completedLines.push(this.currentLine);
        this.currentLine = '';
        this.carriageReturnPending = false;
      } else if (ch === '\r') {
        // CR moves cursor to column 0; only overwrite if printable content follows
        // before \n. This naturally preserves lines terminated by \r\n or PTY ONLCR \r\r\n.
        this.carriageReturnPending = true;
      } else if (ch === '\b') {
        this.carriageReturnPending = false;
        if (this.currentLine.length > 0) {
          this.currentLine = this.currentLine.slice(0, -1);
        }
      } else if (ch !== undefined) {
        const code = ch.charCodeAt(0);
        // Drop remaining non-printable C0 control chars except tab
        if (code < 0x20 && ch !== '\t') {
          continue;
        }
        if (this.carriageReturnPending) {
          this.currentLine = '';
          this.carriageReturnPending = false;
        }
        if (this.currentLine.length < this.maxLineLength) {
          this.currentLine += ch;
        }
      }
    }

    return completedLines;
  }

  /**
   * Peek the current incomplete line without clearing it.
   */
  peekPartialLine(): string {
    return this.currentLine;
  }

  /**
   * Flush any remaining partial line (e.g. on process exit).
   */
  flush(): string[] {
    const out: string[] = [];
    if (this.currentLine.length > 0) {
      out.push(this.currentLine);
      this.currentLine = '';
    }
    this.pendingEscape = '';
    this.carriageReturnPending = false;
    return out;
  }

  reset(): void {
    this.pendingEscape = '';
    this.currentLine = '';
    this.carriageReturnPending = false;
  }
}

/**
 * Build a sanitized environment from an explicit allowlist plus overrides.
 * Never copies full process.env blindly.
 */
export function buildSanitizedEnv(
  sourceEnv: NodeJS.ProcessEnv,
  allowlist: readonly string[] = ['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TERM'],
  overrides: Record<string, string> = {},
): Record<string, string> {
  const result: Record<string, string> = {
    TERM: 'xterm-256color',
  };
  for (const key of allowlist) {
    const val = sourceEnv[key];
    if (typeof val === 'string') {
      result[key] = val;
    }
  }
  for (const [key, val] of Object.entries(overrides)) {
    result[key] = val;
  }
  return result;
}
