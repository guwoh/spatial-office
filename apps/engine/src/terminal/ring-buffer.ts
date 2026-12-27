export const DEFAULT_TERMINAL_BUFFER_MAX_BYTES = 256 * 1024; // 256 KiB per room

export interface TerminalChunkEntry {
  outputSeq: number;
  data: string;
  bytes: number;
}

export interface TerminalSnapshotResult {
  throughSeq: number;
  data: string;
  truncated: boolean;
  totalBytes: number;
}

export interface TerminalReplayResult {
  gap: boolean;
  earliestAvailableSeq: number;
  latestSeq: number;
  chunks: TerminalChunkEntry[];
}

/**
 * Bounded per-run terminal output ring buffer.
 * Preserves raw ANSI bytes for xterm.js while strictly enforcing maxBytes (default 256 KiB).
 * Tracks monotonic outputSeq per run and detects replay gaps when old chunks are evicted.
 */
export class TerminalRingBuffer {
  private readonly maxBytes: number;
  private readonly chunks: TerminalChunkEntry[] = [];
  private totalBytes = 0;
  private latestSeq = 0;
  private evicted = false;

  constructor(maxBytes: number = DEFAULT_TERMINAL_BUFFER_MAX_BYTES) {
    if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
      throw new Error(`Invalid maxBytes: ${maxBytes}`);
    }
    this.maxBytes = maxBytes;
  }

  append(rawData: string): TerminalChunkEntry {
    this.latestSeq += 1;
    let data = rawData;
    let bytes = Buffer.byteLength(data, 'utf8');

    // If a single chunk exceeds maxBytes, keep only the trailing maxBytes safely on a UTF-8 boundary
    if (bytes > this.maxBytes) {
      const buf = Buffer.from(data, 'utf8');
      let start = buf.length - this.maxBytes;
      // Advance past UTF-8 continuation bytes (10xxxxxx) to avoid splitting a multibyte char
      while (start < buf.length && (buf[start]! & 0xc0) === 0x80) {
        start += 1;
      }
      data = buf.subarray(start).toString('utf8');
      bytes = Buffer.byteLength(data, 'utf8');
      this.chunks.length = 0;
      this.totalBytes = 0;
      this.evicted = true;
    }

    const entry: TerminalChunkEntry = {
      outputSeq: this.latestSeq,
      data,
      bytes,
    };
    this.chunks.push(entry);
    this.totalBytes += bytes;

    while (this.totalBytes > this.maxBytes && this.chunks.length > 1) {
      const removed = this.chunks.shift()!;
      this.totalBytes -= removed.bytes;
      this.evicted = true;
    }

    return entry;
  }

  snapshot(): TerminalSnapshotResult {
    return {
      throughSeq: this.latestSeq,
      data: this.chunks.map((c) => c.data).join(''),
      truncated: this.evicted,
      totalBytes: this.totalBytes,
    };
  }

  replayAfter(lastOutputSeq: number): TerminalReplayResult {
    const earliest =
      this.chunks.length > 0 ? this.chunks[0]!.outputSeq : this.latestSeq + 1;

    if (lastOutputSeq >= this.latestSeq) {
      return {
        gap: false,
        earliestAvailableSeq: earliest,
        latestSeq: this.latestSeq,
        chunks: [],
      };
    }

    // If the client's next needed sequence (lastOutputSeq + 1) was evicted, report a gap
    if (this.chunks.length > 0 && lastOutputSeq + 1 < earliest) {
      return {
        gap: true,
        earliestAvailableSeq: earliest,
        latestSeq: this.latestSeq,
        chunks: [],
      };
    }

    const replay = this.chunks.filter((c) => c.outputSeq > lastOutputSeq);
    return {
      gap: false,
      earliestAvailableSeq: earliest,
      latestSeq: this.latestSeq,
      chunks: replay,
    };
  }

  getLatestSeq(): number {
    return this.latestSeq;
  }

  getTotalBytes(): number {
    return this.totalBytes;
  }

  getMaxBytes(): number {
    return this.maxBytes;
  }

  clear(): void {
    this.chunks.length = 0;
    this.totalBytes = 0;
    this.latestSeq = 0;
    this.evicted = false;
  }
}
