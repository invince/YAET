/**
 * SessionRegistry: liveness probes, owner filtering, output ring buffer.
 * Run: node --test back/src/runtime/core/sessionRegistry.spec.js
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { SessionRegistry, isSessionAlive } = require('./sessionRegistry');

function sessionWith(overrides = {}) {
  return Object.assign(new EventEmitter(), overrides);
}

describe('isSessionAlive', () => {
  it('rejects a missing session', () => {
    assert.equal(isSessionAlive(null), false);
  });

  it('prefers isAlive()', () => {
    assert.equal(isSessionAlive({ isAlive: () => true, isConnected: () => false }), true);
    assert.equal(isSessionAlive({ isAlive: () => false, isConnected: () => true }), false);
  });

  it('falls back to isConnected()', () => {
    assert.equal(isSessionAlive({ isConnected: () => true }), true);
    assert.equal(isSessionAlive({ isConnected: () => false }), false);
  });

  it('falls back to the _connected flag', () => {
    assert.equal(isSessionAlive({ _connected: true }), true);
    assert.equal(isSessionAlive({ _connected: false }), false);
  });

  it('treats a throwing probe as dead', () => {
    assert.equal(isSessionAlive({ isAlive: () => { throw new Error('boom'); } }), false);
  });

  it('treats stateless connectors as alive', () => {
    assert.equal(isSessionAlive({}), true);
  });
});

describe('SessionRegistry', () => {
  it('registers, gets and lists sessions', () => {
    const reg = new SessionRegistry();
    const s = sessionWith();
    reg.register('s1', 'ssh', 'owner-a', s, 'chat-1');

    assert.equal(reg.get('s1').session, s);
    const all = reg.list();
    assert.equal(all.length, 1);
    assert.deepEqual(
      { id: all[0].id, type: all[0].type, owner: all[0].owner, chatSessionId: all[0].chatSessionId },
      { id: 's1', type: 'ssh', owner: 'owner-a', chatSessionId: 'chat-1' },
    );
  });

  it('filters by owner', () => {
    const reg = new SessionRegistry();
    reg.register('s1', 'ssh', 'owner-a', sessionWith());
    reg.register('s2', 'ssh', 'owner-b', sessionWith());
    assert.deepEqual(reg.list('owner-a').map(x => x.id), ['s1']);
  });

  it('caps the output ring buffer at maxBufferLines', () => {
    const reg = new SessionRegistry({ maxBufferLines: 10 });
    const s = sessionWith();
    reg.register('s1', 'ssh', 'o', s);
    for (let i = 0; i < 12; i++) s.emit('output', { data: `line-${i}` });

    const out = reg.read('s1').output;
    assert.equal(out.length, 10);
    assert.equal(out[0].data, 'line-2');
    assert.equal(out[9].data, 'line-11');
  });

  it('read(lastN) overrides the default tail length', () => {
    const reg = new SessionRegistry();
    const s = sessionWith();
    reg.register('s1', 'ssh', 'o', s);
    for (let i = 0; i < 5; i++) s.emit('output', { data: `l${i}` });
    assert.deepEqual(reg.read('s1', 2).output.map(x => x.data), ['l3', 'l4']);
  });

  it('reports running state through the liveness probe', () => {
    const reg = new SessionRegistry();
    const s = sessionWith({ isAlive: () => false });
    reg.register('s1', 'ssh', 'o', s);
    assert.equal(reg.read('s1').running, false);
  });

  it('returns null for an unknown session', () => {
    assert.equal(new SessionRegistry().read('nope'), null);
  });

  it('auto-unregisters on disconnect', () => {
    const reg = new SessionRegistry();
    const s = sessionWith();
    reg.register('s1', 'ssh', 'o', s);
    s.emit('disconnect');
    assert.equal(reg.get('s1'), undefined);
  });

  it('ignores maxBufferLines below 10', () => {
    const reg = new SessionRegistry();
    assert.equal(reg.maxBufferLines, 50);
    reg.maxBufferLines = 5;
    assert.equal(reg.maxBufferLines, 50);
    reg.maxBufferLines = 20;
    assert.equal(reg.maxBufferLines, 20);
  });
});
