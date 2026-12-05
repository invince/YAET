/**
 * known_hosts injection + fail-closed host-key verification (GitHub #272).
 *
 * `plugins/<name>/backend` may only depend on `back/src/runtime/interfaces/**`.
 * The pinned-key store is a stateful runtime service, so the composition root
 * injects it (`ctx.knownHostsService`, instance or `(log) => instance`). Without
 * it the connector must REFUSE the handshake — never trust-on-first-use.
 *
 * Run: node --test plugins/ssh-terminal/backend/ssh.connector.knownhosts.spec.js
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { SshTerminalSession } = require('./ssh.connector');
const { keyInfo } = require('../../../back/src/runtime/interfaces/hostKeyInfo');

const silent = { info() {}, warn() {}, error() {}, debug() {} };

/** Build a wire-format SSH public-key blob (string key-type, string key). */
function wireKey(keyType = 'ssh-ed25519', key = Buffer.alloc(32, 7)) {
  const head = Buffer.from(keyType, 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(head.length, 0);
  const klen = Buffer.alloc(4);
  klen.writeUInt32BE(key.length, 0);
  return Buffer.concat([len, head, klen, key]);
}

/** Fake pinned-key store: records calls and returns a scripted status. */
function fakeStore(status = 'MATCH') {
  const calls = [];
  return {
    calls,
    verify(host, port, keyType, base64) {
      calls.push({ host, port, keyType, base64 });
      return status;
    },
  };
}

describe('ssh connector: known_hosts injection', () => {
  it('source never imports runtime/services (only interfaces/)', () => {
    const src = fs.readFileSync(path.join(__dirname, 'ssh.connector.js'), 'utf8');
    assert.equal(src.includes('runtime/services'), false, 'ssh.connector.js must not import runtime/services');
  });

  it('the published keyInfo facade matches the runtime implementation', () => {
    const real = require('../../../back/src/runtime/services/knownHostsService').keyInfo;
    assert.equal(keyInfo, real, 'interfaces/hostKeyInfo must be a pure re-export, not a copy');
    assert.match(keyInfo('ssh-ed25519', Buffer.alloc(32, 7).toString('base64')).sha256, /^SHA256:/);
  });

  it('fails closed: no injected store means the session refuses to connect', async () => {
    const session = new SshTerminalSession(silent);

    await assert.rejects(
      session.connect({ host: '127.0.0.1', port: 1, username: 'x', password: 'y', readyTimeout: 1000 }),
      /no KnownHostsService injected/,
    );
    assert.throws(() => session._knownHostsSvc(), /no KnownHostsService injected/);
  });

  it('rejects an injected object that cannot verify keys', () => {
    const session = new SshTerminalSession(silent, null, { knownHostsService: { list: () => [] } });
    assert.throws(() => session._knownHostsSvc(), /no KnownHostsService injected/);
  });

  it('verifies against the injected instance (pinned key → handshake allowed)', () => {
    const store = fakeStore('MATCH');
    const session = new SshTerminalSession(silent, null, { knownHostsService: store });
    const collector = {};
    const verify = session._buildVerifier('srv.lan', 22, 'target', collector, null);

    assert.equal(verify(wireKey()), true);
    assert.deepEqual(collector, {}, 'a pinned match must not record a failure');
    assert.equal(store.calls.length, 1);
    assert.equal(store.calls[0].host, 'srv.lan');
    assert.equal(store.calls[0].port, 22);
    assert.equal(store.calls[0].keyType, 'ssh-ed25519');
    assert.equal(typeof store.calls[0].base64, 'string');
    assert.equal(store.calls[0].base64.length > 0, true);
  });

  it('rejects an unknown key and records the classified failure (HOST_KEY_UNKNOWN path)', () => {
    const store = fakeStore('UNKNOWN');
    const session = new SshTerminalSession(silent, null, { knownHostsService: store });
    const collector = {};
    const verify = session._buildVerifier('srv.lan', 2222, 'target', collector, null);

    assert.equal(verify(wireKey()), false);
    assert.equal(collector.failure.status, 'UNKNOWN');
    assert.equal(collector.failure.leg, 'target');
    assert.equal(collector.failure.host, 'srv.lan');
    assert.equal(collector.failure.port, 2222);
    assert.equal(collector.failure.keyType, 'ssh-ed25519');
  });

  it('rejects a changed key and records CHANGED (HOST_KEY_CHANGED path)', () => {
    const session = new SshTerminalSession(silent, null, { knownHostsService: fakeStore('CHANGED') });
    const collector = {};
    const verify = session._buildVerifier('srv.lan', 22, 'jumper', collector, null);

    assert.equal(verify(wireKey()), false);
    assert.equal(collector.failure.status, 'CHANGED');
    assert.equal(collector.failure.leg, 'jumper');
  });

  it('accepts a (log) => instance factory and calls it with the session logger', () => {
    const store = fakeStore('MATCH');
    const seen = [];
    const session = new SshTerminalSession(silent, null, {
      knownHostsService: (log) => {
        seen.push(log);
        return store;
      },
    });

    assert.equal(session._knownHostsSvc(), store);
    assert.deepEqual(seen, [silent]);
    assert.equal(session._knownHostsSvc(), store, 'resolved once, then cached');
    assert.equal(seen.length, 1);
  });

  it('trustOnce still bypasses verification for exactly that key', () => {
    const store = fakeStore('UNKNOWN');
    const session = new SshTerminalSession(silent, null, { knownHostsService: store });
    const collector = {};
    const raw = wireKey();
    const keyType = 'ssh-ed25519';
    // The connector fingerprints/hands over the WHOLE wire blob, base64-encoded.
    const base64 = raw.toString('base64');
    const verify = session._buildVerifier('srv.lan', 22, 'target', collector, { keyType, base64 });

    assert.equal(verify(raw), true, 'the one-shot approved key is accepted');
    assert.equal(store.calls.length, 0, 'approved key must not touch the store');
    assert.deepEqual(collector, {});
  });
});
