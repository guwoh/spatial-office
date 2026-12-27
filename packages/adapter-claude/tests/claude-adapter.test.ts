import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CLAUDE_SAFE_INTERACTIVE_ARGS,
  createClaudeAdapter,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = path.resolve(
  __dirname,
  '../../../fixtures/transcripts/claude-2.1.336.synthetic.json',
);

const ctx = {
  roomId: 'room-claude',
  runId: 'run-c-0001',
  nowIso: () => '2026-12-24T02:00:00.000Z',
};

describe('ClaudeAdapter (v0.1.0 for claude 2.1.336)', () => {
  const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));

  it('distinguishes itself as real-cli with quietInferenceExpected', () => {
    const adapter = createClaudeAdapter();
    expect(adapter.id).toBe('claude');
    expect(adapter.adapterKind).toBe('real-cli');
    expect(adapter.testedCliVersion).toBe('2.1.336');
    expect(adapter.capabilities.quietInferenceExpected).toBe(true);
  });

  it('rejects forbidden permission-bypass flags', () => {
    const adapter = createClaudeAdapter();
    const baseProfile = {
      profileId: 'claude-safe',
      adapter: 'claude',
      executable: '/usr/bin/claude',
      args: [...CLAUDE_SAFE_INTERACTIVE_ARGS],
      cwd: '/tmp/ws',
    };

    const spec = adapter.buildLaunchSpec(baseProfile);
    expect(spec.args).toContain('--permission-mode');
    expect(spec.args).toContain('default');

    for (const badArgs of [
      ['--dangerously-skip-permissions'],
      ['--allow-dangerously-skip-permissions'],
      ['--permission-mode', 'bypassPermissions'],
      ['--permission-mode=dontAsk'],
      ['--permission-mode=auto'],
    ]) {
      expect(() =>
        adapter.buildLaunchSpec({ ...baseProfile, args: badArgs }),
      ).toThrow(/Forbidden unsafe CLI flag/);
    }
  });

  it('parses split stream-json transcript deterministically', () => {
    const adapter = createClaudeAdapter();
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
      'task_completed',
    ]);
  });

  it('parses interactive ANSI/CR/split prompt without false error triggers', () => {
    const adapter = createClaudeAdapter();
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
      expect(adapter.formatApproval(p.prompt, 'n')).toBe('n\r');
    }
  });

  it('treats trust and auth dialogs as UNKNOWN (manual terminal only)', () => {
    const adapter = createClaudeAdapter();
    const parser = adapter.createSessionParser();

    const trustEv = parser
      .ingest(fixture.trustChunk, ctx)
      .find((e) => e.type === 'prompt_detected');
    expect(trustEv?.type).toBe('prompt_detected');
    if (trustEv?.type === 'prompt_detected') {
      expect(trustEv.prompt.kind).toBe('UNKNOWN');
      expect(adapter.formatApproval(trustEv.prompt, 'y')).toBeNull();
    }

    const authEv = parser
      .ingest(fixture.authChunk, ctx)
      .find((e) => e.type === 'prompt_detected');
    expect(authEv?.type).toBe('prompt_detected');
    if (authEv?.type === 'prompt_detected') {
      expect(authEv.reason).toBe('auth-required');
      expect(authEv.prompt.kind).toBe('UNKNOWN');
      expect(adapter.formatApproval(authEv.prompt, 'y')).toBeNull();
    }
  });
});
