import { describe, expect, it } from 'vitest';
import {
  buildSanitizedEnv,
  StreamNormalizer,
} from '../src/index.js';

describe('StreamNormalizer', () => {
  it('reassembles lines split across arbitrary chunks', () => {
    const norm = new StreamNormalizer();
    expect(norm.ingest('hel')).toEqual([]);
    expect(norm.ingest('lo wo')).toEqual([]);
    expect(norm.ingest('rld\r\nsec')).toEqual(['hello world']);
    expect(norm.ingest('ond\n')).toEqual(['second']);
    expect(norm.flush()).toEqual([]);
  });

  it('strips ANSI CSI and OSC sequences including split escape chunks', () => {
    const norm = new StreamNormalizer();
    // Split an ANSI color sequence right in the middle: \x1b[32m
    expect(norm.ingest('\x1b[3')).toEqual([]);
    expect(norm.ingest('2m[MOCK:READY]\x1b[0m ok\r\n')).toEqual([
      '[MOCK:READY] ok',
    ]);
    // OSC window title sequence
    expect(norm.ingest('\x1b]0;Window Title\x07line-after-osc\n')).toEqual([
      'line-after-osc',
    ]);
  });

  it('handles carriage-return redraws and PTY ONLCR double-CR line endings', () => {
    const norm = new StreamNormalizer();
    const lines = norm.ingest('Loading 10%\rLoading 50%\rLoading 100%\r\r\n');
    expect(lines).toEqual(['Loading 100%']);
    // Split \r and \n across chunks
    expect(norm.ingest('[MOCK:READY] ok\r')).toEqual([]);
    expect(norm.ingest('\r\n')).toEqual(['[MOCK:READY] ok']);
  });

  it('handles backspace edits and preserves multibyte UTF-8 text', () => {
    const norm = new StreamNormalizer();
    expect(norm.ingest('abx\bc — 日本語 🚀\n')).toEqual(['abc — 日本語 🚀']);
  });

  it('sanitizes environment using explicit allowlist without leaking secrets', () => {
    const fakeEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin:/bin',
      HOME: '/home/tester',
      OPENAI_API_KEY: 'sk-secret-never-copy',
      ANTHROPIC_API_KEY: 'sk-ant-secret-never-copy',
    };
    const sanitized = buildSanitizedEnv(fakeEnv, ['PATH', 'HOME'], {
      CUSTOM_FLAG: '1',
    });
    expect(sanitized.PATH).toBe('/usr/bin:/bin');
    expect(sanitized.HOME).toBe('/home/tester');
    expect(sanitized.CUSTOM_FLAG).toBe('1');
    expect(sanitized.TERM).toBe('xterm-256color');
    expect(sanitized.OPENAI_API_KEY).toBeUndefined();
    expect(sanitized.ANTHROPIC_API_KEY).toBeUndefined();
  });
});
