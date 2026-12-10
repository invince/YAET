/**
 * Bounded-capture tests for the three SSH exec paths.
 *
 * A real handshake is not needed: ssh2's Client is replaced with an
 * EventEmitter that hands back a controllable PassThrough, so the tests push
 * megabytes through the exact code path the MCP server uses and assert on what
 * is kept, what is counted, and what reaches the spill sink.
 *
 * Run: node --test plugins/ssh-terminal/backend/ssh.connector.capture.spec.js
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX = 64 * 1024;

/** Wire-format SSH public-key blob presented by the fake server. */
function presentedKey(keyType = 'ssh-ed25519', key = Buffer.alloc(32, 7)) {
  const head = Buffer.from(keyType, 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(head.length, 0);
  const klen = Buffer.alloc(4);
  klen.writeUInt32BE(key.length, 0);
  return Buffer.concat([len, head, klen, key]);
}

/** Every Client() the connector creates hands out this controllable stream. */
const streams = [];

class FakeClient extends EventEmitter {
  connect(config) {
    setImmediate(() => {
      // Drive the connector's fail-closed host-key verifier exactly like ssh2
      // does during a handshake. A refused key aborts the connection.
      if (config && typeof config.hostVerifier === 'function' && !config.hostVerifier(presentedKey())) {
        this.emit('error', new Error('handshake failed'));
        this.emit('close', true);
        return;
      }
      this.emit('ready');
    });
  }

  exec(_command, callback) {
    const stream = new PassThrough();
    stream.stderr = new PassThrough();
    streams.push(stream);
    setImmediate(() => callback(null, stream));
  }

  end() {
    setImmediate(() => this.emit('close', false));
  }
}

// Swap ssh2 before the connector is required.
const ssh2Path = require.resolve('ssh2');
require.cache[ssh2Path] = {
  id: ssh2Path,
  filename: ssh2Path,
  loaded: true,
  exports: { Client: FakeClient },
};

const { SshTerminalSession } = require('./ssh.connector');

const silentLog = { info() {}, warn() {}, error() {}, debug() {} };

// The host pins host keys; the connector only verifies against the injected
// service (GitHub #272). Tests inject a stub that trusts every key so exec /
// capture behaviour can be exercised without a known_hosts file.
const trustAllHostKeys = { verify: () => 'MATCH' };

function newSession() {
  return new SshTerminalSession(
    silentLog,
    {
      host: '127.0.0.1',
      port: 22,
      username: 'tester',
      password: 'x',
    },
    { knownHostsService: trustAllHostKeys },
  );
}

/** Wait for the connector to open the next channel (it may take a tick or two). */
async function nextStream(previousCount) {
  for (let i = 0; i < 400; i += 1) {
    if (streams.length > previousCount) return streams[streams.length - 1];
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('connector never opened an exec channel');
}

/** Write `totalBytes` through the fake stream, then close it like ssh2 does. */
async function driveStream(stream, totalBytes, chunkBytes = 64 * 1024) {
  const chunk = Buffer.alloc(chunkBytes, 0x61); // 'a'
  let written = 0;
  while (written < totalBytes) {
    const take = Math.min(chunkBytes, totalBytes - written);
    stream.write(chunk.subarray(0, take));
    written += take;
  }
  // The connector attaches its listeners inside the exec callback, which the
  // fake schedules via setImmediate — emit 'close' only after that ran.
  await new Promise((resolve) => setImmediate(resolve));
  stream.emit('close', 0);
}

describe('SSH exec bounded capture', () => {
  it('exec() keeps only maxOutputBytes and reports totalBytes', async () => {
    const session = newSession();
    const before = streams.length;
    const pending = session.exec('big', 5, { maxOutputBytes: MAX });
    await driveStream(await nextStream(before), 1024 * 1024);
    const result = await pending;

    assert.equal(Buffer.byteLength(result.stdout), MAX, 'stdout must be capped');
    assert.equal(result.stdoutMeta.truncated, true);
    assert.equal(result.stdoutMeta.totalBytes, 1024 * 1024);
    assert.equal(result.exitCode, 0);
  });

  it('execWithSudo() keeps only maxOutputBytes and reports totalBytes', async () => {
    const session = newSession();
    const before = streams.length;
    const pending = session.execWithSudo('big', 'pw', 5, { maxOutputBytes: MAX });
    await driveStream(await nextStream(before), 512 * 1024);
    const result = await pending;

    assert.equal(Buffer.byteLength(result.stdout), MAX);
    assert.equal(result.stdoutMeta.totalBytes, 512 * 1024);
    assert.equal(result.stdoutMeta.truncated, true);
  });

  it('execOnLiveSession() keeps only maxOutputBytes on a pooled connection', async () => {
    const session = newSession();
    session.conn = new FakeClient();
    session._connected = true;
    const before = streams.length;

    const pending = session.execOnLiveSession('big', 5000, { maxOutputBytes: MAX });
    await driveStream(await nextStream(before), 300 * 1024);
    const result = await pending;

    assert.equal(Buffer.byteLength(result.stdout), MAX);
    assert.equal(result.stdoutMeta.totalBytes, 300 * 1024);
    assert.equal(result.stdoutMeta.truncated, true);
  });

  it('omitting maxOutputBytes keeps the legacy unbounded behaviour', async () => {
    const session = newSession();
    const before = streams.length;
    const pending = session.exec('big', 5);
    await driveStream(await nextStream(before), 200 * 1024);
    const result = await pending;

    assert.equal(result.stdoutMeta.totalBytes, 200 * 1024);
    assert.equal(Buffer.byteLength(result.stdout), 200 * 1024);
    assert.equal(result.stdoutMeta.truncated, false);
  });

  it('does not split a multi-byte character at the cap', async () => {
    const session = newSession();
    const cap = 5; // one 'é' is 2 bytes -> cap lands mid-character
    const before = streams.length;
    const pending = session.exec('unicode', 5, { maxOutputBytes: cap });
    const stream = await nextStream(before);
    stream.write(Buffer.from('aééé', 'utf8'));
    await new Promise((resolve) => setImmediate(resolve));
    stream.emit('close', 0);
    const result = await pending;

    assert.equal(result.stdout.includes('\uFFFD'), false, 'no replacement char leaked');
    assert.ok(Buffer.byteLength(result.stdout) <= cap);
    assert.equal(result.stdoutMeta.truncated, true);
  });

  it('writes the FULL stream to the spill sink while keeping memory bounded', async () => {
    const { createSpillStore } = require('../../../back/src/runtime/exec/outputSpill');
    const store = createSpillStore({ maxEntries: 3 });
    const spill = store.open();

    const session = newSession();
    const before = streams.length;
    const pending = session.exec('big', 5, { maxOutputBytes: MAX, spill: spill.sinks });
    await driveStream(await nextStream(before), 1024 * 1024);
    const result = await pending;
    const meta = await spill.finalize();

    assert.equal(Buffer.byteLength(result.stdout), MAX, 'memory copy stays capped');
    assert.equal(meta.stdoutBytes, 1024 * 1024, 'spill file holds every byte');

    const page = store.read({ outputId: meta.outputId, offset: 1024 * 1024 - 10, limitBytes: 10 });
    assert.equal(page.ok, true);
    assert.equal(page.bytesRead, 10);
    assert.equal(page.truncated, false);

    store._private.cleanupDir(meta.dir);
  });
});

describe('SSH host-key failures never leak the remote address', () => {
  const HOST = '203.0.113.9';

  function sessionWith(config, store) {
    return new SshTerminalSession(
      silentLog,
      { host: HOST, port: 22, username: 'tester', password: 'x', ...config },
      { knownHostsService: store },
    );
  }

  it('names the profile (not the IP) in the message, keeps host/port in details', async () => {
    const session = sessionWith({ profileName: 'prod-db' }, { verify: () => 'UNKNOWN' });
    await assert.rejects(
      () => session.connect(),
      (err) => {
        assert.equal(err.code, 'HOST_KEY_UNKNOWN');
        assert.match(err.message, /prod-db/);
        assert.doesNotMatch(err.message, new RegExp(HOST.replace(/\./g, '\\.')));
        assert.equal(err.details.host, HOST);
        assert.equal(err.details.port, 22);
        assert.match(err.details.sha256, /^SHA256:/);
        assert.equal(err.details.keyType, 'ssh-ed25519');
        return true;
      },
    );
  });

  it('falls back to a generic label when no profile name is available', async () => {
    const session = sessionWith({}, { verify: () => 'UNKNOWN' });
    await assert.rejects(
      () => session.connect(),
      (err) => {
        assert.match(err.message, /the selected profile/);
        assert.doesNotMatch(err.message, new RegExp(HOST.replace(/\./g, '\\.')));
        return true;
      },
    );
  });

  it('labels the jumper leg as hop 1 with its own profile name', async () => {
    const session = sessionWith(
      { profileName: 'final-target', jumper: { host: '198.51.100.4', port: 22, username: 'j', password: 'p', profileName: 'bastion' } },
      { verify: () => 'UNKNOWN' },
    );
    await assert.rejects(
      () => session.connect(),
      (err) => {
        assert.equal(err.code, 'HOST_KEY_UNKNOWN');
        assert.match(err.message, /bastion \(hop 1\)/);
        assert.doesNotMatch(err.message, /198\.51\.100\.4/);
        assert.equal(err.details.host, '198.51.100.4');
        assert.equal(err.details.leg, 'jumper');
        return true;
      },
    );
  });
});
