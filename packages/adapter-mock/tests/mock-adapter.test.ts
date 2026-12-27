import { describe, expect, it } from 'vitest';
import { createMockAdapter } from '../src/index.js';

const ctx = {
  roomId: 'room-001',
  runId: 'run-0001',
  nowIso: () => '2026-12-24T02:00:00.000Z',
};

describe('MockAdapter parser & approval safety (A05)', () => {
  it('parses fragmented ANSI-wrapped prompt chunks accurately', () => {
    const adapter = createMockAdapter();
    const parser = adapter.createSessionParser();

    const chunks = [
      '\x1b[33m[MOCK:PRO',
      'MPT] id=p-42 kind=CONFIR',
      'MATION options=yes,no message="Apply',
      ' layout changes?"\x1b[0m\r\n',
    ];

    const events = chunks.flatMap((c) => parser.ingest(c, ctx));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'prompt_detected',
      prompt: {
        id: 'p-42',
        kind: 'CONFIRMATION',
        options: ['yes', 'no'],
        message: 'Apply layout changes?',
      },
    });

    // formatApproval allows valid option and rejects invalid ones
    if (events[0]?.type === 'prompt_detected') {
      expect(adapter.formatApproval(events[0].prompt, 'yes')).toBe('yes\r');
      expect(adapter.formatApproval(events[0].prompt, 'no')).toBe('no\r');
      expect(adapter.formatApproval(events[0].prompt, 'maybe')).toBeNull();
    }
  });

  it('does NOT mistake misleading free text for ERROR, DONE, or structured approval', () => {
    const adapter = createMockAdapter();
    const parser = adapter.createSessionParser();

    const misleading = [
      'Error: simulated compiler warning in user code\r\n',
      'FAILED: unit test log line without structured tag\r\n',
      'DONE: build step printed in plain text\r\n',
      'Proceed? [yes/no]: \r\n',
    ].join('');

    const events = parser.ingest(misleading, ctx);
    expect(events.length).toBe(4);
    for (const ev of events) {
      expect(ev.type).toBe('activity');
    }
  });

  it('routes malformed/UNKNOWN prompts to manual input only (formatApproval returns null)', () => {
    const adapter = createMockAdapter();
    const parser = adapter.createSessionParser();

    const events = parser.ingest(
      '[MOCK:PROMPT] unrecognized interactive widget format\r\n',
      ctx,
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('prompt_detected');
    if (events[0]?.type === 'prompt_detected') {
      expect(events[0].prompt.kind).toBe('UNKNOWN');
      expect(events[0].prompt.options).toEqual([]);
      expect(adapter.formatApproval(events[0].prompt, 'yes')).toBeNull();
    }
  });

  it('parses full work + progress + redraw + done sequence', () => {
    const adapter = createMockAdapter();
    const parser = adapter.createSessionParser();

    const stream =
      '[MOCK:READY] agent ready pid=100\r\n' +
      '[MOCK:TASK_START] task=build-ui\r\n' +
      'spinner...\r[MOCK:PROGRESS] step 1/2 (50%)\r\n' +
      '[MOCK:PROGRESS] step 2/2 (100%)\r\n' +
      '[MOCK:DONE] task=build-ui completed\r\n';

    const events = parser.ingest(stream, ctx);
    expect(events.map((e) => e.type)).toEqual([
      'ready',
      'task_started',
      'progress',
      'progress',
      'task_completed',
    ]);
    expect(events[2]).toMatchObject({ type: 'progress', progress: 50 });
    expect(events[3]).toMatchObject({ type: 'progress', progress: 100 });
  });
});
