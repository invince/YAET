const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SessionRecorderRegistry, safeId } = require('./sessionRecorder');
const { parseAsciinema, replayOutput } = require('./asciinema');

let tmp;
let log;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-rec-'));
  log = { info() {}, warn() {}, error() {} };
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

function registry(now = () => 1_700_000_000_000) {
  return new SessionRecorderRegistry({ dir: () => path.join(tmp, 'recordings'), log, now });
}

test('records a session to a .cast file and round-trips it', async () => {
  const reg = registry();
  const file = reg.start('sess-1', { cols: 100, rows: 30, title: 'ssh web1' });
  assert.match(path.basename(file), /^sess-1-.*\.cast$/);
  assert.equal(reg.isRecording('sess-1'), true);

  reg.output('sess-1', '$ echo hi\r\n');
  reg.input('sess-1', 'echo hi\r');
  reg.resize('sess-1', 120, 40);
  reg.output('sess-1', 'hi\r\n');

  assert.equal(reg.stop('sess-1'), file);
  assert.equal(reg.isRecording('sess-1'), false);
  await new Promise((resolve) => setTimeout(resolve, 50)); // stream flush

  const { header, events } = parseAsciinema(fs.readFileSync(file, 'utf8'));
  assert.equal(header.width, 100);
  assert.equal(header.title, 'ssh web1');
  assert.deepEqual(events.map((e) => e[1]), ['o', 'i', 'r', 'o']);
  assert.equal(replayOutput(events), '$ echo hi\r\nhi\r\n');
});

test('unknown or stopped session events are no-ops', () => {
  const reg = registry();
  reg.output('nope', 'x'); // must not throw
  reg.start('s', {});
  reg.stop('s');
  reg.output('s', 'late');
  assert.equal(reg.isRecording('s'), false);
});

test('starting twice keeps the same file; two sessions are independent', () => {
  const reg = registry();
  const a = reg.start('a', {});
  assert.equal(reg.start('a', {}), a);
  const b = reg.start('b', {});
  assert.notEqual(a, b);
  reg.output('a', 'only-a');
  reg.output('b', 'only-b');
  reg.stopAll();
  assert.equal(reg.isRecording('a'), false);
  assert.equal(reg.isRecording('b'), false);
});

test('safeId strips path separators so the file cannot escape the folder', () => {
  assert.equal(safeId('../../etc/passwd'), '.._.._etc_passwd');
  assert.equal(safeId(''), 'session');
  assert.equal(safeId(null), 'session');
});
