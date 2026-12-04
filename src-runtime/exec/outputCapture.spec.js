const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createStreamCapture } = require('./outputCapture');


describe('outputCapture spill sink', () => {
  it('accepts the object form and forwards every byte to the sink', () => {
    const { createStreamCapture } = require('./outputCapture');
    const seen = [];
    const sink = { write: (b) => seen.push(Buffer.from(b)), end: (cb) => cb && cb(), once: () => {} };
    const capture = createStreamCapture({ maxBytes: 4, sink });

    capture.push(Buffer.from('ab'));
    capture.push(Buffer.from('cdefgh'));

    const meta = capture.result();
    assert.equal(meta.text, 'abcd', 'memory copy stays capped');
    assert.equal(meta.totalBytes, 8);
    assert.equal(meta.truncated, true);
    assert.equal(Buffer.concat(seen).toString(), 'abcdefgh', 'sink gets the full stream');
  });

  it('finish() closes the sink and resolves the same metadata', async () => {
    const { createStreamCapture } = require('./outputCapture');
    let ended = false;
    const sink = { write() {}, end: (cb) => { ended = true; if (cb) cb(); }, once: () => {} };
    const capture = createStreamCapture({ maxBytes: 100, sink });
    capture.push(Buffer.from('hello'));

    const meta = await capture.finish();
    assert.equal(ended, true);
    assert.equal(meta.text, 'hello');
    assert.equal(meta.truncated, false);
  });

  it('keeps working when the sink throws (a broken spill must not kill exec)', () => {
    const { createStreamCapture } = require('./outputCapture');
    const sink = { write() { throw new Error('ENOSPC'); }, end: (cb) => cb && cb(), once: () => {} };
    const capture = createStreamCapture({ maxBytes: 10, sink });
    capture.push(Buffer.from('data'));
    assert.equal(capture.result().text, 'data');
  });
});

describe('outputCapture', () => {
  it('keeps only the prefix and counts the full stream', () => {
    const capture = createStreamCapture(4);
    capture.push('abc');
    capture.push(Buffer.from('defg'));
    capture.push('h');

    assert.deepEqual(capture.result(), {
      text: 'abcd',
      truncated: true,
      totalBytes: 8,
    });
  });

  it('does not mark an exact-fit stream as truncated', () => {
    const capture = createStreamCapture(4);
    capture.push('abcd');

    assert.deepEqual(capture.result(), {
      text: 'abcd',
      truncated: false,
      totalBytes: 4,
    });
  });

  it('avoids emitting a replacement character when the cap splits UTF-8', () => {
    const capture = createStreamCapture(3);
    capture.push('ééé');

    const result = capture.result();
    assert.equal(result.text, 'é');
    assert.equal(result.truncated, true);
    assert.equal(result.totalBytes, 6);
  });

  it('keeps everything when no cap is given', () => {
    const capture = createStreamCapture();
    capture.push('hello');
    capture.push(' world');

    assert.deepEqual(capture.result(), {
      text: 'hello world',
      truncated: false,
      totalBytes: 11,
    });
  });

  it('supports a zero cap and ignores late pushes', () => {
    const capture = createStreamCapture(0);
    capture.push('abc');
    const first = capture.result();
    capture.push('def');

    assert.deepEqual(first, { text: '', truncated: true, totalBytes: 3 });
    assert.deepEqual(capture.result(), first);
  });
});
