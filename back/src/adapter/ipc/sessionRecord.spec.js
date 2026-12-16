const { test } = require('node:test');
const assert = require('node:assert/strict');
const { initSessionRecordIpc } = require('./sessionRecord');

function fakeIpc() {
  const handlers = new Map();
  return { handlers, handle: (channel, fn) => handlers.set(channel, fn) };
}

function fakeRecorder() {
  const active = new Set();
  return {
    active,
    start: (id) => { active.add(id); return `/tmp/recordings/${id}.cast`; },
    stop: (id) => (active.delete(id) ? `/tmp/recordings/${id}.cast` : null),
    isRecording: (id) => active.has(id),
  };
}

test('start/stop/status round-trip through the IPC handlers', () => {
  const ipc = fakeIpc();
  initSessionRecordIpc(ipc, fakeRecorder(), () => ({}));
  const start = ipc.handlers.get('session.record.start');
  const stop = ipc.handlers.get('session.record.stop');
  const status = ipc.handlers.get('session.record.status');

  assert.deepEqual(start(null, { id: 's1', cols: 100, rows: 30 }), { recording: true, file: 's1.cast' });
  assert.equal(status(null, { id: 's1' }).recording, true);
  assert.deepEqual(stop(null, { id: 's1' }), { recording: false, file: 's1.cast', path: '/tmp/recordings/s1.cast' });
  assert.equal(status(null, { id: 's1' }).recording, false);
});

test('start is refused when recording is disabled in settings', () => {
  const ipc = fakeIpc();
  initSessionRecordIpc(ipc, fakeRecorder(), () => ({ terminal: { recordingEnabled: false } }));
  assert.throws(
    () => ipc.handlers.get('session.record.start')(null, { id: 's1' }),
    (err) => err.code === 'RECORDING_DISABLED',
  );
});

test('missing id is rejected', () => {
  const ipc = fakeIpc();
  initSessionRecordIpc(ipc, fakeRecorder(), () => null);
  assert.throws(() => ipc.handlers.get('session.record.start')(null, {}), /id is required/);
});
