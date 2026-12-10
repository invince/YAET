/**
 * Unit tests for the MCP/ACP SSH connection pool (Phase 2).
 * Run: node --test src-runtime/session/sshPool.spec.js
 */
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createSshPool, runWithPool, poolKey, configFingerprint, authFingerprint } = require('./sshPool');
const { runSshCommand } = require('../exec/execShared');

const CONFIG = {
  host: '10.0.0.10',
  port: 22,
  username: 'root',
  password: 'secret',
};

function fakeSessions(options = {}) {
  const sessions = [];
  let totalExecCalls = 0;
  const createSession = () => {
    const session = {
      connected: false,
      closed: false,
      execCalls: 0,
      sudoCalls: 0,
      async connectForExec() {
        this.connected = true;
        if (options.failConnect) throw new Error('connect failed');
      },
      isConnected() {
        return this.connected && !this.closed;
      },
      async execOnLiveSession(command, timeoutMs, opts) {
        this.execCalls += 1;
        this.lastExecOpts = opts;
        this.lastExecTimeoutMs = timeoutMs;
        totalExecCalls += 1;
        if (options.execDelayMs) {
          await new Promise((resolve) => setTimeout(resolve, options.execDelayMs));
        }
        if (options.failExec && options.failExec(totalExecCalls)) {
          throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
        }
        if (options.failHostKey && options.failHostKey(totalExecCalls)) {
          throw Object.assign(new Error('unknown host key'), { code: 'HOST_KEY_UNKNOWN' });
        }
        return { stdout: `${command}:${this.execCalls}`, stderr: '', exitCode: 0 };
      },
      async execWithSudoOnLiveSession(command, sudoPassword, timeoutMs, opts) {
        this.sudoCalls += 1;
        this.lastSudoOpts = opts;
        this.lastSudoTimeoutMs = timeoutMs;
        return { stdout: `${command}:${this.sudoCalls}`, stderr: '', exitCode: 0 };
      },
      async close() {
        this.closed = true;
        this.connected = false;
      },
    };
    sessions.push(session);
    return session;
  };
  return { createSession, sessions };
}

describe('SSH connection pool', () => {
  let pool;

  afterEach(async () => {
    if (pool) await pool.closeAll();
    pool = null;
  });

  it('reuses one authenticated session for sequential commands', async () => {
    const fake = fakeSessions();
    pool = createSshPool({ createSession: fake.createSession, enabled: true });

    const first = await runWithPool(pool, CONFIG, (session) => runSshCommand(session, 'one'));
    const second = await runWithPool(pool, CONFIG, (session) => runSshCommand(session, 'two'));

    assert.equal(first.ok, true);
    assert.equal(second.ok, true);
    assert.equal(fake.sessions.length, 1);
    assert.equal(fake.sessions[0].execCalls, 2);
  });

  it('does not close a session while a command is still running', async () => {
    const fake = fakeSessions({ execDelayMs: 40 });
    pool = createSshPool({ createSession: fake.createSession, enabled: true, ttlMs: 10 });

    const running = runWithPool(pool, CONFIG, (session) => runSshCommand(session, 'slow'));
    await new Promise((resolve) => setTimeout(resolve, 25));

    assert.equal(fake.sessions[0].closed, false);
    const result = await running;
    assert.equal(result.ok, true);
    assert.equal(result.stdout, 'slow:1');
  });

  it('invalidates and retries once when the pooled connection fails', async () => {
    const fake = fakeSessions({ failExec: (call) => call === 1 });
    pool = createSshPool({ createSession: fake.createSession, enabled: true });

    const result = await runWithPool(pool, CONFIG, (session) => runSshCommand(session, 'ls'));

    assert.equal(result.ok, true);
    assert.equal(result.stdout, 'ls:1');
    assert.equal(fake.sessions.length, 2);
    assert.equal(fake.sessions[0].closed, true);
  });

  it('does not retry host-key failures', async () => {
    const fake = fakeSessions({ failHostKey: (call) => call === 1 });
    pool = createSshPool({ createSession: fake.createSession, enabled: true });

    const result = await runWithPool(pool, CONFIG, (session) => runSshCommand(session, 'ls'));

    assert.equal(result.ok, false);
    assert.equal(result.code, 'HOST_KEY_UNKNOWN');
    assert.equal(fake.sessions.length, 1);
  });

  it('changes the pool key when credentials rotate', () => {
    assert.notEqual(
      poolKey({ ...CONFIG, password: 'one' }),
      poolKey({ ...CONFIG, password: 'two' }),
    );
    assert.notEqual(
      poolKey({ ...CONFIG, privateKey: 'key-one' }),
      poolKey({ ...CONFIG, privateKey: 'key-two' }),
    );
    assert.notEqual(
      poolKey({ ...CONFIG, passphrase: 'one' }),
      poolKey({ ...CONFIG, passphrase: 'two' }),
    );
    assert.notEqual(
      poolKey({ ...CONFIG, jumper: { ...CONFIG, password: 'one' } }),
      poolKey({ ...CONFIG, jumper: { ...CONFIG, password: 'two' } }),
    );
  });

  it('identifies credentials by an opaque in-process id, never a SHA-256 digest', () => {
    const secret = 'correct horse battery staple';
    const id = authFingerprint(secret);

    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      'the fingerprint must be a random UUID');
    assert.notEqual(id, crypto.createHash('sha256').update(secret).digest('hex'),
      'the fingerprint must not be the bare SHA-256 of the secret');
    assert.equal(authFingerprint(secret), id, 'the same secret keeps its id within the process');
    assert.notEqual(authFingerprint(`${secret}!`), id, 'different secrets must not collide');
    assert.equal(authFingerprint(''), null);

    const fingerprint = configFingerprint({ ...CONFIG, password: secret });
    assert.ok(!fingerprint.includes(crypto.createHash('sha256').update(secret).digest('hex')),
      'the pool key must not embed a digest of the password');
  });

  it('can be disabled for debugging and closes one-shot sessions', async () => {
    const fake = fakeSessions();
    pool = createSshPool({ createSession: fake.createSession, enabled: false });

    await runWithPool(pool, CONFIG, (session) => runSshCommand(session, 'one'));
    await runWithPool(pool, CONFIG, (session) => runSshCommand(session, 'two'));

    assert.equal(fake.sessions.length, 2);
    assert.equal(fake.sessions[0].closed, true);
    assert.equal(fake.sessions[1].closed, true);
  });
});


describe('SSH pool option passthrough', () => {
  it('forwards exec options (output cap / spill sinks) to execOnLiveSession', async () => {
    const fake = fakeSessions();
    const pool = createSshPool({ createSession: fake.createSession });
    const lease = await pool.acquire(CONFIG);

    const sinkA = { write() {}, end(cb) { if (cb) cb(); }, once() {} };
    const sinkB = { write() {}, end(cb) { if (cb) cb(); }, once() {} };
    const opts = { maxOutputBytes: 1234, spill: { stdout: sinkA, stderr: sinkB } };

    await lease.executor.exec('uptime', 5, opts);

    const session = fake.sessions[0];
    assert.deepEqual(session.lastExecOpts, opts, 'opts must reach execOnLiveSession');
    assert.equal(session.lastExecTimeoutMs, 5000, 'timeoutSeconds becomes ms');

    await lease.executor.execWithSudo('id', 'pw', 3, { maxOutputBytes: 99 });
    assert.deepEqual(session.lastSudoOpts, { maxOutputBytes: 99 });
    assert.equal(session.lastSudoTimeoutMs, 3000);

    await pool.closeAll();
  });
});

describe('SSH connector error events (regression: MCP server must survive)', () => {
  // A failed handshake (closed port here) makes SshTerminalSession emit 'error'.
  // With no listener subscribed, EventEmitter throws ERR_UNHANDLED_ERROR and the
  // whole MCP server process dies mid-session — this test would crash the runner.
  it('a failed connect rejects instead of killing the process', async () => {
    const { SshTerminalSession } = require('../../../../plugins/ssh-terminal/backend/ssh.connector');
    const log = { info() {}, warn() {}, error() {}, debug() {} };
    const session = new SshTerminalSession(log, {
      host: '127.0.0.1',
      port: 1, // nothing listens here -> ECONNREFUSED
      username: 'nobody',
      password: 'irrelevant',
      readyTimeout: 3000,
    }, {
      // #272: the host injects the pinned-key store; a stub that trusts every
      // key keeps this test about the failed handshake, not about host keys.
      knownHostsService: () => ({ verify: () => 'MATCH' }),
    });
    let rejected = false;
    try {
      if (typeof session.connectForExec === 'function') await session.connectForExec();
      else await session.connect({ noShell: true });
    } catch {
      rejected = true;
    }
    assert.equal(rejected, true, 'connect must reject');
    try { await session.close(); } catch { /* ignore */ }
  });
});
