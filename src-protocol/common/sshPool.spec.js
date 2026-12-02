/**
 * Unit tests for the MCP/ACP SSH connection pool (Phase 2).
 * Run: node --test src-protocol/common/sshPool.spec.js
 */
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { createSshPool, runWithPool, poolKey } = require('./sshPool');
const { runSshCommand } = require('./execShared');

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
      async execOnLiveSession(command) {
        this.execCalls += 1;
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
      async execWithSudoOnLiveSession(command) {
        this.sudoCalls += 1;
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

describe('SSH connector error events (regression: MCP server must survive)', () => {
  // A failed handshake (closed port here) makes SshTerminalSession emit 'error'.
  // With no listener subscribed, EventEmitter throws ERR_UNHANDLED_ERROR and the
  // whole MCP server process dies mid-session — this test would crash the runner.
  it('a failed connect rejects instead of killing the process', async () => {
    const { SshTerminalSession } = require('../../plugins/ssh-terminal/backend/ssh.connector');
    const log = { info() {}, warn() {}, error() {}, debug() {} };
    const session = new SshTerminalSession(log, {
      host: '127.0.0.1',
      port: 1, // nothing listens here -> ECONNREFUSED
      username: 'nobody',
      password: 'irrelevant',
      readyTimeout: 3000,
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
