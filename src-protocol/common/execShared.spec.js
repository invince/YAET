/**
 * localExec tests for the spawn-based, bounded-capture implementation.
 *
 * The old child_process.exec version had maxBuffer: 10MB, so a command that
 * legitimately produced 20MB came back as an error with no output at all. These
 * tests pin the new behaviour: big output is data (capped + counted), only a
 * timeout or a spawn failure is an error.
 *
 * Run: node --test src-protocol/common/execShared.spec.js
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { localExec } = require('./execShared');
const { createSpillStore, getSpillStore } = require('./outputSpill');
const { DEFAULT_MAX_OUTPUT_BYTES, maxOutputBytes } = require('./toolResult');

const silent = process.platform === 'win32';

describe('localExec bounded capture', { skip: silent }, () => {
  it('reports a nonzero exit as data (ok stays true)', async () => {
    const result = await localExec('echo out; echo err >&2; exit 7');
    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 7);
    assert.equal(result.stdout, 'out\n');
    assert.equal(result.stderr, 'err\n');
    assert.equal(result.truncated, false);
  });

  it('returns 5 MB of output capped instead of failing on maxBuffer', async () => {
    const result = await localExec("yes abcdefgh | head -c 5242880", { maxOutputBytes: DEFAULT_MAX_OUTPUT_BYTES });
    assert.equal(result.ok, true, `expected ok:true, got ${JSON.stringify(result).slice(0, 200)}`);
    assert.equal(result.truncated, true);
    assert.equal(result.totalBytes, 5242880);
    assert.equal(Buffer.byteLength(result.stdout), DEFAULT_MAX_OUTPUT_BYTES);
    assert.match(result.hint, /capped/i);
  });

  it('returns 20 MB of output capped instead of erroring', async () => {
    const result = await localExec("yes x | head -c 20971520", { maxOutputBytes: 1024 });
    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 0);
    assert.equal(result.truncated, true);
    assert.equal(result.totalBytes, 20971520);
    assert.equal(Buffer.byteLength(result.stdout), 1024);
  });

  it('keeps the exit code when output is capped', async () => {
    const result = await localExec("yes y | head -c 300000; exit 3", { maxOutputBytes: 1024 });
    assert.equal(result.exitCode, 3);
    assert.equal(result.ok, true);
    assert.equal(result.truncated, true);
  });

  it('times out as an error but still returns the partial output', async () => {
    const result = await localExec('echo before-timeout; sleep 30', { timeoutSeconds: 1 });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'TIMEOUT');
    assert.match(result.error, /timed out/i);
    assert.equal(result.stdout, 'before-timeout\n');
    assert.match(result.hint, /Partial output/i);
  });

  it('spills the full 5 MB to disk while the in-memory copy stays capped', async () => {
    const store = createSpillStore({ maxEntries: 3, maxBytes: 64 * 1024 * 1024 });
    const spill = store.open();
    const result = await localExec("yes abcdefgh | head -c 5242880", {
      maxOutputBytes: DEFAULT_MAX_OUTPUT_BYTES,
      spill,
    });

    assert.equal(result.ok, true);
    assert.equal(Buffer.byteLength(result.stdout), DEFAULT_MAX_OUTPUT_BYTES);
    assert.equal(result.totalBytes, 5242880);
    assert.ok(result.outputId, 'result must carry an outputId');
    assert.match(result.hint, /outputId/);

    const tail = store.read({ outputId: result.outputId, offset: 5242880 - 9, limitBytes: 9 });
    assert.equal(tail.ok, true);
    assert.equal(tail.bytesRead, 9);
    assert.equal(tail.truncated, false);
    assert.equal(tail.totalBytes, 5242880);
    assert.equal(Buffer.byteLength(tail.content, 'utf8') > 0, true);

    const head = store.read({ outputId: result.outputId, limitBytes: 9 });
    assert.equal(head.content, 'abcdefgh\n');
    assert.equal(head.truncated, true);

    const viaTool = getSpillStore();
    assert.ok(viaTool, 'shared store is available to the tool layer');
    store._private.cleanupDir(store.get(result.outputId).dir);
  });

  it('honours YAET_MCP_MAX_OUTPUT_BYTES through maxOutputBytes()', async () => {
    const previous = process.env.YAET_MCP_MAX_OUTPUT_BYTES;
    process.env.YAET_MCP_MAX_OUTPUT_BYTES = '100';
    try {
      assert.equal(maxOutputBytes(), 100);
      const result = await localExec('yes z | head -c 1000', { maxOutputBytes: maxOutputBytes() });
      assert.equal(Buffer.byteLength(result.stdout), 100);
      assert.equal(result.totalBytes, 1000);
    } finally {
      if (previous === undefined) delete process.env.YAET_MCP_MAX_OUTPUT_BYTES;
      else process.env.YAET_MCP_MAX_OUTPUT_BYTES = previous;
    }
  });
});
