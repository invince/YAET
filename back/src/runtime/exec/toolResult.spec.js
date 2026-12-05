/**
 * Shared exec-result envelope: shape, byte caps, hint precedence.
 * Run: node --test back/src/runtime/exec/toolResult.spec.js
 */
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const {
  DEFAULT_MAX_OUTPUT_BYTES,
  maxOutputBytes,
  buildExecResult,
} = require('./toolResult');

afterEach(() => {
  delete process.env.YAET_MCP_MAX_OUTPUT_BYTES;
});

describe('maxOutputBytes', () => {
  it('defaults to 64 KiB', () => {
    assert.equal(maxOutputBytes(), DEFAULT_MAX_OUTPUT_BYTES);
    assert.equal(DEFAULT_MAX_OUTPUT_BYTES, 64 * 1024);
  });

  it('honors a positive numeric override', () => {
    process.env.YAET_MCP_MAX_OUTPUT_BYTES = '10';
    assert.equal(maxOutputBytes(), 10);
    process.env.YAET_MCP_MAX_OUTPUT_BYTES = '10.9';
    assert.equal(maxOutputBytes(), 10);
  });

  it('ignores invalid / non-positive overrides', () => {
    for (const v of ['abc', '0', '-5']) {
      process.env.YAET_MCP_MAX_OUTPUT_BYTES = v;
      assert.equal(maxOutputBytes(), DEFAULT_MAX_OUTPUT_BYTES);
    }
  });
});

describe('buildExecResult', () => {
  it('returns the default envelope', () => {
    assert.deepEqual(buildExecResult(), {
      ok: true,
      exitCode: 0,
      stdout: '',
      stderr: '',
      truncated: false,
      totalBytes: 0,
    });
  });

  it('keeps nonzero exit codes as data, not failure', () => {
    const r = buildExecResult({ ok: true, exitCode: 7, stdout: 'x' });
    assert.equal(r.ok, true);
    assert.equal(r.exitCode, 7);
    assert.equal(r.stdout, 'x');
  });

  it('keeps stdout and stderr separate', () => {
    const r = buildExecResult({ stdout: 'out', stderr: 'err' });
    assert.equal(r.stdout, 'out');
    assert.equal(r.stderr, 'err');
  });

  it('caps each stream and reports truncation', () => {
    process.env.YAET_MCP_MAX_OUTPUT_BYTES = '10';
    const r = buildExecResult({ stdout: 'abcdefghijklmnop' });
    assert.equal(r.stdout, 'abcdefghij');
    assert.equal(r.truncated, true);
    assert.equal(r.totalBytes, 16);
    assert.match(r.hint, /capped at 10 bytes/);
  });

  it('does not leave a split multi-byte character', () => {
    process.env.YAET_MCP_MAX_OUTPUT_BYTES = '1';
    const r = buildExecResult({ stdout: 'é' });
    assert.equal(r.stdout, '');
    assert.equal(r.truncated, true);
    assert.equal(r.totalBytes, 2);
  });

  it('trusts capture metadata instead of re-capping', () => {
    const r = buildExecResult({
      stdout: 'ignored',
      stdoutMeta: { text: 'pre', truncated: true, totalBytes: 999 },
    });
    assert.equal(r.stdout, 'pre');
    assert.equal(r.truncated, true);
    assert.equal(r.totalBytes, 999);
  });

  it('honors explicit truncated/totalBytes overrides', () => {
    const r = buildExecResult({ stdout: 'x', truncated: true, totalBytes: 5 });
    assert.equal(r.truncated, true);
    assert.equal(r.totalBytes, 5);
  });

  it('lets an explicit hint win over the cap message', () => {
    const r = buildExecResult({ stdout: 'x', truncated: true, hint: 'spilled to /tmp/x' });
    assert.equal(r.hint, 'spilled to /tmp/x');
  });

  it('carries error and code when the command could not run', () => {
    const r = buildExecResult({ ok: false, error: 'spawn failed', code: 'ENOENT' });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'spawn failed');
    assert.equal(r.code, 'ENOENT');
  });
});
