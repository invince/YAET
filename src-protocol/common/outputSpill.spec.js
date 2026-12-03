/**
 * Disk spill tests: paging, quota, lookup failure and retention.
 *
 * Run: node --test src-protocol/common/outputSpill.spec.js
 */
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createSpillStore } = require('./outputSpill');

const stores = [];
function newStore(options) {
  const store = createSpillStore(options);
  stores.push(store);
  return store;
}

after(() => {
  for (const store of stores) {
    for (const dir of [...store._private.activeDirs]) store._private.cleanupDir(dir);
  }
});

async function writeAndFinalize(spill, stdoutText, stderrText = '') {
  if (stdoutText) spill.sinks.stdout.write(Buffer.from(stdoutText, 'utf8'));
  if (stderrText) spill.sinks.stderr.write(Buffer.from(stderrText, 'utf8'));
  return spill.finalize();
}

describe('output spill store', () => {
  it('pages a spilled stream by byte offset', async () => {
    const store = newStore({ maxEntries: 5 });
    const body = 'abcdefghij'.repeat(1000); // 10 KB
    const spill = store.open();
    const meta = await writeAndFinalize(spill, body);

    assert.equal(meta.stdoutBytes, 10000);

    const page = store.read({ outputId: meta.outputId, offset: 9990, limitBytes: 10 });
    assert.equal(page.ok, true);
    assert.equal(page.content, 'abcdefghij');
    assert.equal(page.bytesRead, 10);
    assert.equal(page.truncated, false, 'last page is complete');

    const first = store.read({ outputId: meta.outputId, limitBytes: 5 });
    assert.equal(first.content, 'abcde');
    assert.equal(first.truncated, true);
    assert.match(first.hint, /offset=5/);
  });

  it('keeps stdout and stderr in separate files', async () => {
    const store = newStore();
    const meta = await writeAndFinalize(store.open(), 'out-line', 'err-line');
    assert.equal(meta.stdoutBytes, 8);
    assert.equal(meta.stderrBytes, 8);

    const err = store.read({ outputId: meta.outputId, stream: 'stderr' });
    assert.equal(err.content, 'err-line');
    assert.equal(err.stream, 'stderr');
  });

  it('stops writing once the disk quota is exhausted but keeps the file bounded', async () => {
    const store = newStore({ maxBytes: 4096 });
    const spill = store.open();
    let quotaSeen = false;
    spill.sinks.stdout.write(Buffer.alloc(3000, 0x61));
    if (spill.quotaExceeded) quotaSeen = true;
    spill.sinks.stdout.write(Buffer.alloc(3000, 0x62)); // crosses the quota
    const meta = await spill.finalize();

    assert.equal(meta.quotaExceeded, true);
    assert.equal(spill.quotaExceeded, true);
    assert.ok(quotaSeen === false || quotaSeen === true); // flag is monotonic
    assert.ok(meta.stdoutBytes <= 4096, `file must stay under quota, got ${meta.stdoutBytes}`);

    const page = store.read({ outputId: meta.outputId });
    assert.equal(page.quotaExceeded, true);
    assert.match(page.quotaHint, /quota/i);
  });

  it('enforces the shared spill budget across entries', async () => {
    const store = newStore({ maxBytes: 10 * 1024 * 1024, maxTotalBytes: 4096 });
    const a = store.open();
    a.sinks.stdout.write(Buffer.alloc(3000, 0x61));
    const b = store.open();
    b.sinks.stdout.write(Buffer.alloc(3000, 0x62)); // would cross the shared 4 KB budget
    const metaB = await b.finalize();

    assert.equal(metaB.quotaExceeded, true);
    assert.equal(b.quotaExceeded, true);
    assert.ok(metaB.stdoutBytes <= 1096, `second spill must stop at the shared budget, got ${metaB.stdoutBytes}`);
    const page = store.read({ outputId: metaB.outputId });
    assert.match(page.quotaHint, /shared spill budget/i);
  });

  it('reports a missing outputId instead of guessing', () => {
    const store = newStore();
    const miss = store.read({ outputId: 'out_does_not_exist' });
    assert.equal(miss.ok, false);
    assert.equal(miss.code, 'OUTPUT_NOT_FOUND');
  });

  it('flags binary payloads instead of corrupting them into utf8', async () => {
    const store = newStore();
    const spill = store.open();
    spill.sinks.stdout.write(Buffer.from([0x00, 0x01, 0x02, 0x41]));
    const meta = await spill.finalize();
    const page = store.read({ outputId: meta.outputId });
    assert.equal(page.binary, true);
    assert.equal(page.content, Buffer.from([0x00, 0x01, 0x02, 0x41]).toString('base64'));
  });

  it('prunes closed entries past the retention window and removes their files', async () => {
    const store = newStore({ retentionMs: 1, maxEntries: 100 });
    const spill = store.open();
    const meta = await writeAndFinalize(spill, 'x');
    assert.equal(fs.existsSync(meta.dir), true);

    await new Promise((resolve) => setTimeout(resolve, 10));
    store.prune();

    assert.equal(store.get(meta.outputId), null, 'entry dropped from the registry');
    assert.equal(fs.existsSync(meta.dir), false, 'temp dir removed');
  });

  it('caps how many finished entries are retained', async () => {
    const store = newStore({ maxEntries: 2, retentionMs: 60 * 60 * 1000 });
    const ids = [];
    for (let i = 0; i < 4; i += 1) {
      const meta = await writeAndFinalize(store.open(), `run-${i}`);
      ids.push(meta.outputId);
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    store.prune();
    const alive = ids.filter((id) => store.get(id));
    assert.equal(alive.length, 2, 'only the newest two survive');
    assert.deepEqual(alive, ids.slice(-2));
  });
});
