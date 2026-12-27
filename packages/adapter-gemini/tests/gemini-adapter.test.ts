import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  createGeminiAdapter,
  GEMINI_SAFE_INTERACTIVE_ARGS,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = path.resolve(
  __dirname,
  '../../../fixtures/transcripts/gemini-0.71.1.synthetic.json',
);

const ctx = {
  roomId: 'room-gemini',
  runId: 'run-g-0001',
  nowIso: () => '2026-12-24T02:00:00.000Z',
};

describe('GeminiAdapter (v0.1.0 for gemini 0.71.1)', () => {
  const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));

  it('distinguishes itself as real-cli with quietInferenceExpected', () => {
    const adapter = createGeminiAdapter();
    expect(adapter.id).toBe('gemini');
    expect(adapter.adapterKind).toBe('real-cli');
    expect(adapter.testedCliVersion).toBe('0.71.1');
    expect(adapter.capabilities.quietInferenceExpected).toBe(true);
    expect(adapter.capabilities.structuredEvents).toBe(true);
  });

  it('rejects forbidden permission-bypass flags and sanitizes env', () => {
    const adapter = createGeminiAdapter();
    const baseProfile = {
      profileId: 'gemini-safe',
      adapter: 'gemini',
      executable: '/usr/bin/gemini',
      args: [...GEMINI_SAFE_INTERACTIVE_ARGS],
      cwd: '/tmp/ws',
    };

    // Safe args succeed
    const spec = adapter.buildLaunchSpec(baseProfile);
    expect(spec.args).toEqual(['--approval-mode', 'default']);
    expect(spec.env.TERM).toBeDefined();

    // Forbidden bypass flags must throw
    for (const badArgs of [
      ['-y'],
      ['--yolo'],
      ['--approval-mode', 'yolo'],
      ['--approval-mode=auto_edit'],
      ['--skip-trust'],
      ['--allowed-tools', 'shell'],
    ]) {
      expect(() =>
        adapter.buildLaunchSpec({ ...baseProfile, args: badArgs }),
      ).toThrow(/Forbidden unsafe CLI flag/);
    }
  });

  it('parses split stream-json transcript deterministically', () => {
    const adapter = createGeminiAdapter();
    const parser = adapter.createSessionParser();
    const events = [];
    for (const chunk of fixture.streamJsonChunks) {
      events.push(...parser.ingest(chunk, ctx));
    }
    events.push(...parser.flush(ctx));

    expect(events.map((e) => e.type)).toEqual([
      'ready',
      'task_started',
      'activity',
      'activity',
      'task_completed',
    ]);
  });

  it('parses interactive ANSI/CR/split prompt without false error triggers', () => {
    const adapter = createGeminiAdapter();
    const parser = adapter.createSessionParser();
    const events = [];
    for (const chunk of fixture.interactiveChunks) {
      events.push(...parser.ingest(chunk, ctx));
    }

    expect(events.some((e) => e.type === 'ready')).toBe(true);
    expect(events.some((e) => e.type === 'task_failed')).toBe(false);

    const prompts = events.filter((e) => e.type === 'prompt_detected');
    expect(prompts).toHaveLength(1);
    const p = prompts[0];
    if (p?.type === 'prompt_detected') {
      expect(p.prompt.kind).toBe('CONFIRMATION');
      expect(p.prompt.options).toEqual(['y', 'n']);
      expect(adapter.formatApproval(p.prompt, 'y')).toBe('y\r');
      expect(adapter.formatApproval(p.prompt, 'invalid')).toBeNull();
    }
  });

  it('treats auth screen as UNKNOWN prompt (never auto-approvable)', () => {
    const adapter = createGeminiAdapter();
    const parser = adapter.createSessionParser();
    const events = parser.ingest(fixture.authChunk, ctx);
    const authEvent = events.find((e) => e.type === 'prompt_detected');
    expect(authEvent).toBeDefined();
    if (authEvent?.type === 'prompt_detected') {
      expect(authEvent.reason).toBe('auth-required');
      expect(authEvent.prompt.kind).toBe('UNKNOWN');
      expect(authEvent.prompt.options).toEqual([]);
      expect(adapter.formatApproval(authEvent.prompt, 'y')).toBeNull();
    }
  });
});
