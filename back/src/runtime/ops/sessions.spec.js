const test = require('node:test');
const assert = require('node:assert/strict');
const { openLocal, closeRegistered } = require('./sessions');
const { SessionRegistry } = require('../core/sessionRegistry');

const log = { info() {}, warn() {}, error() {} };

function fakeSession() {
  const listeners = {};
  return {
    connected: null,
    closed: 0,
    on(evt, cb) { listeners[evt] = cb; return this; },
    emit(evt, payload) { listeners[evt]?.(payload); },
    async connect(opts) { this.connected = opts; },
    close() { this.closed += 1; },
  };
}

test('ops.sessions: openLocal connects, registers with owner "user" and reports through the registry', async () => {
  const registry = new SessionRegistry();
  const session = fakeSession();
  const opened = await openLocal({
    id: 'tab-1', log, registry, terminalExec: '/bin/bash', cwd: '/tmp',
    createSession: () => session,
  });
  assert.equal(opened, session);
  assert.equal(session.connected.terminalExec, '/bin/bash');
  assert.equal(session.connected.cwd, '/tmp');
  assert.equal(registry.get('tab-1').session, session);
  assert.equal(registry.get('tab-1').owner, 'user', 'GUI tabs are owned by the user');
});

test('ops.sessions: connect config is passed through, explicit cwd wins', async () => {
  const registry = new SessionRegistry();
  const session = fakeSession();
  await openLocal({
    id: 'tab-2', log, registry, config: { cwd: '/cfg', extra: 1 }, cwd: '/explicit',
    createSession: () => session,
  });
  assert.equal(session.connected.cwd, '/explicit');
  assert.equal(session.connected.extra, 1);
});

test('ops.sessions: closeRegistered closes and unregisters once', async () => {
  const registry = new SessionRegistry();
  const session = fakeSession();
  await openLocal({ id: 'tab-3', log, registry, createSession: () => session });

  assert.equal(closeRegistered(registry, 'tab-3'), true);
  assert.equal(session.closed, 1);
  assert.equal(registry.get('tab-3'), undefined);
  assert.equal(closeRegistered(registry, 'tab-3'), false, 'second close is a no-op');
});

test('ops.sessions: openLocal requires an id', async () => {
  await assert.rejects(() => openLocal({ log, registry: new SessionRegistry(), createSession: fakeSession }), /id is required/);
});
