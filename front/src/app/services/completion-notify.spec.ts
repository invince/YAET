import {
  extractCompletionSignal,
  buildWebhookPayload,
  normalizeNotifyMode,
} from './completion-notify';

describe('extractCompletionSignal', () => {
  it('detects a bare BEL', () => {
    expect(extractCompletionSignal('done\x07')).toEqual({ kind: 'bell', text: '' });
  });

  it('detects OSC 9 with BEL terminator', () => {
    expect(extractCompletionSignal('\x1b]9;build finished\x07')).toEqual({
      kind: 'osc9', text: 'build finished',
    });
  });

  it('detects OSC 777 notify with title and text', () => {
    const signal = extractCompletionSignal('\x1b]777;notify;Title Here;body text\x07');
    expect(signal).toEqual({ kind: 'osc777', title: 'Title Here', text: 'body text' });
  });

  it('detects OSC 9 with ST terminator', () => {
    expect(extractCompletionSignal('\x1b]9;done\x1b\\')?.kind).toBe('osc9');
  });

  it('returns null for ordinary output', () => {
    expect(extractCompletionSignal('hello world\n$ ')).toBeNull();
    expect(extractCompletionSignal('')).toBeNull();
    expect(extractCompletionSignal(null as any)).toBeNull();
  });

  it('does not treat a BEL inside an OSC 9 payload as a bare bell first', () => {
    const signal = extractCompletionSignal('noise \x1b]9;task done\x07 more');
    expect(signal?.kind).toBe('osc9');
    expect(signal?.text).toBe('task done');
  });
});

describe('buildWebhookPayload', () => {
  it('builds a JSON payload with defaults for a bare bell', () => {
    const payload = buildWebhookPayload('web-1', { kind: 'bell', text: '' }, new Date('2026-12-16T00:00:00Z'));
    expect(payload.source).toBe('yaet-terminal');
    expect(payload.session).toBe('web-1');
    expect(payload.title).toBe('YAET — web-1');
    expect(payload.text).toBe('Command finished');
    expect(payload.ts).toBe('2026-12-16T00:00:00.000Z');
  });
});

describe('normalizeNotifyMode', () => {
  it('defaults unknown values to toast and keeps off/full', () => {
    expect(normalizeNotifyMode(undefined)).toBe('toast');
    expect(normalizeNotifyMode('off')).toBe('off');
    expect(normalizeNotifyMode('full')).toBe('full');
    expect(normalizeNotifyMode('bogus')).toBe('toast');
  });
});
