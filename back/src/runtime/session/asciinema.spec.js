const { test } = require('node:test');
const assert = require('node:assert/strict');
const { AsciinemaRecorder, parseAsciinema, replayOutput } = require('./asciinema');

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

test('records output/input/resize with relative timestamps', () => {
  const c = clock();
  const rec = new AsciinemaRecorder({ cols: 120, rows: 40, title: 'web1', now: c.now });
  rec.output('$ ls\r\n');
  c.advance(500);
  rec.input('ls\r');
  c.advance(250);
  rec.resize(100, 30);

  assert.equal(rec.header.version, 2);
  assert.equal(rec.header.width, 120);
  assert.equal(rec.header.title, 'web1');
  assert.deepEqual(rec.events, [
    [0, 'o', '$ ls\r\n'],
    [0.5, 'i', 'ls\r'],
    [0.75, 'r', '100x30'],
  ]);
});

test('empty data and invalid sizes are not recorded', () => {
  const rec = new AsciinemaRecorder({ now: () => 0 });
  assert.equal(rec.output(''), false);
  assert.equal(rec.output(undefined), false);
  assert.equal(rec.resize(0, 24), false);
  assert.equal(rec.events.length, 0);
});

test('serialize -> parse round-trips events and output is byte-identical', () => {
  const c = clock();
  const rec = new AsciinemaRecorder({ now: c.now });
  // escapes, CJK, partial UTF-8 sequences split across chunks, CRLF
  const chunks = ['\x1b[1;31mred\x1b[0m ', '中文', '\xe4\xb8', '\xad', '\r\n\x07'];
  for (const chunk of chunks) { rec.output(chunk); c.advance(33); }

  const { header, events, skipped } = parseAsciinema(rec.serialize());
  assert.equal(skipped, 0);
  assert.equal(header.version, 2);
  assert.deepEqual(events, rec.events);
  assert.equal(replayOutput(events), chunks.join(''));
});

test('parse skips malformed lines and rejects a bad header', () => {
  const text = [
    JSON.stringify({ version: 2, width: 80, height: 24 }),
    '[0, "o", "hi"]',
    'not json',
    '[1, "o"]',
    JSON.stringify([2, 'r', '90x30']),
  ].join('\n');
  const { events, skipped } = parseAsciinema(text);
  assert.equal(skipped, 2);
  assert.deepEqual(events, [[0, 'o', 'hi'], [2, 'r', '90x30']]);

  assert.throws(() => parseAsciinema(''), /empty recording/);
  assert.throws(() => parseAsciinema('garbage'), /invalid recording header/);
  assert.throws(() => parseAsciinema(JSON.stringify({ version: 1 })), /unsupported asciinema version: 1/);
});

test('replayOutput ignores input and resize events', () => {
  assert.equal(replayOutput([[0, 'o', 'a'], [1, 'i', 'x'], [2, 'r', '80x24'], [3, 'o', 'b']]), 'ab');
});
