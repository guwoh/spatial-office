import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TERMINAL_BUFFER_MAX_BYTES,
  TerminalRingBuffer,
} from '../src/terminal/ring-buffer.js';

describe('TerminalRingBuffer (A07)', () => {
  it('defaults to 256 KiB cap and never exceeds maxBytes under burst output', () => {
    const buf = new TerminalRingBuffer();
    expect(buf.getMaxBytes()).toBe(DEFAULT_TERMINAL_BUFFER_MAX_BYTES);
    expect(buf.getMaxBytes()).toBe(256 * 1024);

    // Append 512 KiB of raw ANSI chunks
    const chunk = `\x1b[36m${'X'.repeat(4090)}\x1b[0m\r\n`;
    for (let i = 0; i < 140; i += 1) {
      buf.append(chunk);
      expect(buf.getTotalBytes()).toBeLessThanOrEqual(256 * 1024);
    }

    const snap = buf.snapshot();
    expect(snap.truncated).toBe(true);
    expect(snap.throughSeq).toBe(140);
    expect(Buffer.byteLength(snap.data, 'utf8')).toBeLessThanOrEqual(256 * 1024);
  });

  it('replays strictly newer chunks and reports gap when requested seq was evicted', () => {
    const buf = new TerminalRingBuffer(64);
    buf.append('0123456789abcdef'); // seq 1 (16B)
    buf.append('1123456789abcdef'); // seq 2 (16B)
    buf.append('2123456789abcdef'); // seq 3 (16B)
    buf.append('3123456789abcdef'); // seq 4 (16B) -> total 64B

    const replayOk = buf.replayAfter(2);
    expect(replayOk.gap).toBe(false);
    expect(replayOk.chunks.map((c) => c.outputSeq)).toEqual([3, 4]);

    // Trigger eviction of seq 1 and seq 2
    buf.append('4123456789abcdef'); // seq 5 -> evicts 1
    buf.append('5123456789abcdef'); // seq 6 -> evicts 2

    const replayGap = buf.replayAfter(1);
    expect(replayGap.gap).toBe(true);
    expect(replayGap.earliestAvailableSeq).toBe(3);
    expect(replayGap.latestSeq).toBe(6);
  });

  it('truncates an oversized single multibyte chunk safely on UTF-8 boundary', () => {
    const buf = new TerminalRingBuffer(16);
    const entry = buf.append('🚀'.repeat(10)); // 40 bytes
    expect(entry.bytes).toBeLessThanOrEqual(16);
    expect(buf.snapshot().data).not.toContain('\uFFFD');
  });
});
