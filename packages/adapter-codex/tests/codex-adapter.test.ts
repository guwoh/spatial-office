import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CODEX_SAFE_INTERACTIVE_ARGS,
  createCodexAdapter,
} from '../src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = path.resolve(
  __dirname,
  '../../../fixtures/transcripts/codex-0.166.0.synthetic.json',
);

const ctx = {
  roomId: 'room-codex',
  runId: 'run-x-0001',
  nowIso: () => '2026-12-24T02:00:00.000Z',
};

describe('CodexAdapter (v0.1.0 for codex-cli 0.166.0)', () => {
  const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));

  it('distinguishes itself as real-cli with quietInferenceExpected', () => {
    const adapter = createCodexAdapter();
    expect(adapter.id).toBe('codex');
    expect(adapter.adapterKind).toBe('real-cli');
    expect(adapter.testedCliVersion).toBe('0.166.0');
    expect(adapter.capabilities.quietInferenceExpected).toBe(true);
  });

  it('rejects forbidden approval/sandbox bypass flags', () => {
    const adapter = createCodexAdapter();
    const baseProfile = {
      profileId: 'codex-safe',
      adapter: 'codex',
      executable: '/usr/bin/codex',
      args: [...CODEX_SAFE_INTERACTIVE_ARGS],
      cwd: '/tmp/ws',
    };

    const spec = adapter.buildLaunchSpec(baseProfile);
    expect(spec.args).toContain('--no-alt-screen');
    expect(spec.args).toContain('read-only');

    for (const badArgs of [
      ['--dangerously-bypass-approvals-and-sandbox'],
      ['--dangerously-bypass-hook-trust'],
      ['--approve-for-me'],
      ['-a', 'never'],
      ['--ask-for-approval=never'],
      ['-s', 'danger-full-access'],
      ['--sandbox=danger-full-access'],
    ]) {
      expect(() =>
        adapter.buildLaunchSpec({ ...baseProfile, args: badArgs }),
      ).toThrow(/Forbidden unsafe CLI flag/);
    }
  });

  it('parses split codex exec --json transcript deterministically', () => {
    const adapter = createCodexAdapter();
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

  it('parses interactive ANSI/CR/confirmation without false error triggers', () => {
    const adapter = createCodexAdapter();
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
      expect(adapter.formatApproval(p.prompt, 'y')).toBe('y\r');
    }
  });

  it('treats auth screen as UNKNOWN (never auto-approvable)', () => {
    const adapter = createCodexAdapter();
    const parser = adapter.createSessionParser();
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
