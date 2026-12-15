/**
 * sessionAttach: stateful PTY tool surface with an injected fake session.
 * Run: node --test back/src/runtime/session/sessionAttach.spec.js
 */
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { createSessionAttachTools } = require('./sessionAttach');
const connectorRegistry = require('../connectors/registry');
const { PluginManager } = require('../core/pluginHost');
const { resetConnectorOwners } = require('../core/pluginRuntime/connectorBridge');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-session-'));

afterEach(() => {
  delete process.env.YAET_MCP_SESSION_MAX_BUFFER_BYTES;
});

class FakeSession extends EventEmitter {
  constructor(behavior = {}) {
    super();
    this.behavior = behavior;
    this.writes = [];
    this.alive = true;
    this.closed = false;
    this.connectOptions = null;
  }

  async connect(options) {
    this.connectOptions = options;
    if (this.behavior.connectError) throw this.behavior.connectError;
    if (this.behavior.initialOutput !== undefined) {
      this.emit('output', { data: this.behavior.initialOutput });
    }
  }

  async write(text) {
    this.writes.push(text);
    if (this.behavior.writeError) throw this.behavior.writeError;
    if (this.behavior.writeResult === false) return false;
    if (this.behavior.reply !== undefined) {
      this.emit('output', { data: this.behavior.reply });
    }
    return true;
  }

  async close() {
    this.closed = true;
    this.alive = false;
    this.emit('shellClose', { exitCode: 0 });
  }

  isAlive() {
    return this.alive;
  }
}

function tools(options = {}) {
  const registry = options.registry || new Map();
  const sessions = [];
  const behavior = options.behavior || {};
  const createLocalSession = options.createLocalSession || (() => {
    const session = new FakeSession(behavior);
    sessions.push(session);
    return session;
  });
  const createSshSession = options.createSshSession || ((config) => {
    const session = new FakeSession(behavior);
    session.config = config;
    sessions.push(session);
    return session;
  });
  const list = createSessionAttachTools({
    ...options,
    registry,
    createLocalSession,
    createSshSession,
  });
  return { registry, sessions, by: Object.fromEntries(list.map(t => [t.name, t.handler])) };
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

describe('session_attach', () => {
  it('attaches a local session and returns initial output', async () => {
    const { by, registry, sessions } = tools({ behavior: { initialOutput: 'ready\n' } });
    const res = await by.session_attach({ waitSeconds: 0 });
    assert.equal(res.ok, true);
    assert.equal(res.code, 'OK');
    assert.equal(res.target, 'local');
    assert.match(res.sessionId, /^local-/);
    assert.equal(res.stdout, 'ready\n');
    assert.equal(res.running, true);
    assert.equal(res.closed, false);
    assert.equal(res.nextOffset, 6);
    assert.equal(res.rows, 24);
    assert.equal(res.cols, 80);
    assert.equal(registry.size, 1);
    assert.equal(sessions[0].connectOptions.rows, 24);
  });

  it('rejects an unsupported target', async () => {
    const { by } = tools();
    const res = await by.session_attach({ target: 'ftp', waitSeconds: 0 });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'TARGET_INVALID');
  });

  it('validates a local cwd', async () => {
    const { by } = tools();
    const missing = await by.session_attach({ cwd: path.join(tmp, 'nope'), waitSeconds: 0 });
    assert.equal(missing.code, 'CWD_NOT_FOUND');

    const file = path.join(tmp, 'plain-file');
    fs.writeFileSync(file, 'x');
    const notDir = await by.session_attach({ cwd: file, waitSeconds: 0 });
    assert.equal(notDir.code, 'CWD_NOT_DIRECTORY');
  });

  it('rejects manual credentials before creating a session', async () => {
    const { by, sessions } = tools({ behavior: { initialOutput: '' } });
    const res = await by.session_attach({
      host: 'h', username: 'u', port: 2222, waitSeconds: 0,
    });
    assert.equal(res.code, 'MANUAL_CREDENTIALS_FORBIDDEN');
    assert.equal(sessions.length, 0);
  });

  it('defaults to local when no ssh fields are present', async () => {
    const { by, sessions } = tools();
    const res = await by.session_attach({ waitSeconds: 0 });
    assert.equal(res.target, 'local');
    assert.equal(sessions[0].config, undefined);
  });

  it('sends initCmd and command with normalized newlines', async () => {
    const { by, sessions } = tools({ behavior: { initialOutput: '' } });
    await by.session_attach({ waitSeconds: 0, initCmd: 'a\r\nb', command: 'ls' });
    assert.deepEqual(sessions[0].writes, ['ab\n', 'ls\n']);
  });

  it('clamps rows/cols through positiveInt', async () => {
    const { by } = tools();
    const res = await by.session_attach({ waitSeconds: 0, rows: 0, cols: 0 });
    assert.equal(res.rows, 24);
    assert.equal(res.cols, 80);
  });

  it('classifies a generic connect failure and drops the entry', async () => {
    const { by, registry } = tools({
      createLocalSession: () => new FakeSession({ connectError: new Error('boom') }),
    });
    const res = await by.session_attach({ waitSeconds: 0 });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'SESSION_ATTACH_FAILED');
    assert.match(res.hint, /Check target/);
    assert.equal(registry.size, 0);
    assert.ok(res.sessionId);
  });

  const classified = [
    ['explicit error code', Object.assign(new Error('x'), { code: 'CONNECT_TIMEOUT' }), 'CONNECT_TIMEOUT', /waitSeconds/],
    ['host key changed', new Error('Host key has changed'), 'HOST_KEY_CHANGED', /known_hosts/],
    ['unknown host key', new Error('host key verification failed'), 'HOST_KEY_UNKNOWN', /known_hosts/],
    ['local terminal failure', new Error('Failed to start shell'), 'LOCAL_TERMINAL_FAILED', /node-pty/],
    ['auth failure', new Error('All configured authentication methods failed'), 'AUTHENTICATION_FAILED', /credentials/],
    ['master key missing', new Error('master key unavailable'), 'MASTER_KEY_UNAVAILABLE', /master key/],
    ['profile missing', new Error('Profile foo not found'), 'PROFILE_NOT_FOUND', /yaet_profiles/],
    ['connect timeout', new Error('operation timed out'), 'CONNECT_TIMEOUT', /waitSeconds/],
  ];
  for (const [name, error, code, hint] of classified) {
    it(`classifies ${name}`, async () => {
      const { by } = tools({ createLocalSession: () => { throw error; } });
      const res = await by.session_attach({ waitSeconds: 0 });
      assert.equal(res.ok, false);
      assert.equal(res.code, code);
      assert.match(res.hint, hint);
    });
  }

  it('enforces maxTrackedSessions', async () => {
    const { by } = tools({ maxTrackedSessions: 1 });
    const first = await by.session_attach({ waitSeconds: 0 });
    assert.equal(first.ok, true);
    try {
      const second = await by.session_attach({ waitSeconds: 0 });
      assert.equal(second.ok, false);
      assert.equal(second.code, 'SESSION_LIMIT_REACHED');
      assert.match(second.hint, /session_close/);
    } finally {
      await by.session_close({ sessionId: first.sessionId });
    }
  });

  it('evicts a closed session to stay under the limit', async () => {
    const { by, sessions, registry } = tools({ maxTrackedSessions: 1 });
    const first = await by.session_attach({ waitSeconds: 0 });
    sessions[0].emit('shellClose', { exitCode: 1 });
    assert.equal(registry.get(first.sessionId).closed, true);

    const second = await by.session_attach({ waitSeconds: 0 });
    assert.equal(second.ok, true);
    assert.equal(registry.size, 1);
    assert.equal(registry.has(first.sessionId), false);
  });

  it('drops the oldest bytes when the buffer overflows', async () => {
    process.env.YAET_MCP_SESSION_MAX_BUFFER_BYTES = '8';
    const { by, registry } = tools({ behavior: { initialOutput: '0123456789' } });
    const res = await by.session_attach({ waitSeconds: 0 });
    assert.equal(res.ok, true);
    assert.equal(res.stdout, '23456789');
    assert.equal(res.offset, 2);
    assert.equal(res.nextOffset, 10);
    assert.equal(res.totalBytes, 10);
    assert.equal(res.dropped, true);
    assert.match(res.hint, /evicted before offset 0/);
    const entry = registry.get(res.sessionId);
    assert.equal(entry.baseOffset, 2);
    assert.equal(entry.droppedBytes, 2);
  });
});

describe('session_send', () => {
  it('requires sessionId and input', async () => {
    const { by } = tools();
    assert.equal((await by.session_send({})).code, 'SESSION_ID_REQUIRED');
    assert.equal((await by.session_send({ sessionId: 'x' })).code, 'INPUT_REQUIRED');
  });

  it('reports an unknown session', async () => {
    const { by } = tools();
    const res = await by.session_send({ sessionId: 'missing', input: 'x' });
    assert.equal(res.code, 'SESSION_NOT_FOUND');
  });

  it('appends a newline and returns the output delta', async () => {
    const { by, sessions } = tools({ behavior: { initialOutput: 'ready\n', reply: 'pong\n' } });
    const attach = await by.session_attach({ waitSeconds: 0 });
    const res = await by.session_send({ sessionId: attach.sessionId, input: 'hi', waitSeconds: 0 });
    assert.equal(res.ok, true);
    assert.deepEqual(sessions[0].writes, ['hi\n']);
    assert.equal(res.stdout, 'pong\n');
    assert.equal(res.nextOffset, 11);
  });

  it('does not append a newline when raw is true', async () => {
    const { by, sessions } = tools({ behavior: { initialOutput: '' } });
    const attach = await by.session_attach({ waitSeconds: 0 });
    await by.session_send({ sessionId: attach.sessionId, input: 'x', raw: true, waitSeconds: 0 });
    assert.deepEqual(sessions[0].writes, ['x']);
  });

  it('marks the session closed when write returns false', async () => {
    const { by, sessions, registry } = tools({ behavior: { initialOutput: '', writeResult: false } });
    const attach = await by.session_attach({ waitSeconds: 0 });
    const res = await by.session_send({ sessionId: attach.sessionId, input: 'x', waitSeconds: 0 });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'SESSION_CLOSED');
    assert.equal(registry.get(attach.sessionId).closed, true);
    assert.equal(sessions[0].writes.length, 1);
  });

  it('refuses a session closed by shellClose', async () => {
    const { by, sessions } = tools({ behavior: { initialOutput: '' } });
    const attach = await by.session_attach({ waitSeconds: 0 });
    sessions[0].emit('shellClose', { exitCode: 3 });
    const res = await by.session_send({ sessionId: attach.sessionId, input: 'x', waitSeconds: 0 });
    assert.equal(res.code, 'SESSION_CLOSED');
  });

  it('classifies a write error by its code', async () => {
    const { by } = tools({
      behavior: { initialOutput: '', writeError: Object.assign(new Error('pipe'), { code: 'EPIPE' }) },
    });
    const attach = await by.session_attach({ waitSeconds: 0 });
    const res = await by.session_send({ sessionId: attach.sessionId, input: 'x', waitSeconds: 0 });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'EPIPE');
  });
});

describe('session_read', () => {
  it('requires sessionId and a known session', async () => {
    const { by } = tools();
    assert.equal((await by.session_read({})).code, 'SESSION_ID_REQUIRED');
    assert.equal((await by.session_read({ sessionId: 'missing' })).code, 'SESSION_NOT_FOUND');
  });

  it('reads the delta since the last read', async () => {
    const { by, sessions } = tools({ behavior: { initialOutput: 'abcdef' } });
    const attach = await by.session_attach({ waitSeconds: 0 });
    sessions[0].emit('output', { data: 'ghij' });
    const res = await by.session_read({ sessionId: attach.sessionId, waitSeconds: 0 });
    assert.equal(res.stdout, 'ghij');
    assert.equal(res.offset, 6);
    assert.equal(res.nextOffset, 10);
  });

  it('reads from an explicit offset and honors limitBytes', async () => {
    const { by } = tools({ behavior: { initialOutput: 'abcdefghij' } });
    const attach = await by.session_attach({ waitSeconds: 0 });
    const all = await by.session_read({ sessionId: attach.sessionId, offset: 0, waitSeconds: 0 });
    assert.equal(all.stdout, 'abcdefghij');
    const limited = await by.session_read({
      sessionId: attach.sessionId, offset: 0, limitBytes: 4, waitSeconds: 0,
    });
    assert.equal(limited.stdout, 'abcd');
    assert.equal(limited.truncated, true);
    assert.match(limited.hint, /Read the remainder with offset 4/);
  });

  it('waits for new output to go idle', async () => {
    const { by, sessions } = tools({ behavior: { initialOutput: '' } });
    const attach = await by.session_attach({ waitSeconds: 0 });
    setTimeout(() => sessions[0].emit('output', { data: 'later' }), 10);
    const res = await by.session_read({
      sessionId: attach.sessionId, waitSeconds: 1, idleMs: 50,
    });
    assert.equal(res.stdout, 'later');
    assert.equal(res.idle, true);
    assert.equal(res.timedOut, false);
  });

  it('reports a closed session when waiting', async () => {
    const { by, sessions } = tools({ behavior: { initialOutput: '' } });
    const attach = await by.session_attach({ waitSeconds: 0 });
    sessions[0].emit('shellClose', { exitCode: 2 });
    const res = await by.session_read({ sessionId: attach.sessionId, waitSeconds: 0.2 });
    assert.equal(res.code, 'SESSION_CLOSED');
    assert.equal(res.closed, true);
    assert.equal(res.exitCode, 2);
  });
});

describe('session_close', () => {
  it('requires sessionId and a known session', async () => {
    const { by } = tools();
    assert.equal((await by.session_close({})).code, 'SESSION_ID_REQUIRED');
    assert.equal((await by.session_close({ sessionId: 'missing' })).code, 'SESSION_NOT_FOUND');
  });

  it('closes a session, returns remaining output, and forgets it', async () => {
    const { by, sessions, registry } = tools({ behavior: { initialOutput: 'bye\n' } });
    const attach = await by.session_attach({ waitSeconds: 0 });
    sessions[0].emit('output', { data: 'more' });
    const res = await by.session_close({ sessionId: attach.sessionId });
    assert.equal(res.ok, true);
    assert.equal(res.code, 'OK');
    assert.equal(res.closed, true);
    assert.equal(res.stdout, 'more');
    assert.equal(registry.size, 0);
    assert.equal(sessions[0].closed, true);
    assert.equal((await by.session_close({ sessionId: attach.sessionId })).code, 'SESSION_NOT_FOUND');
  });
});

describe('session_list', () => {
  it('is empty initially', async () => {
    const { by } = tools();
    const res = await by.session_list();
    assert.equal(res.ok, true);
    assert.equal(res.count, 0);
    assert.deepEqual(res.sessions, []);
  });

  it('lists attached sessions with public fields', async () => {
    const { by } = tools({ behavior: { initialOutput: 'x' } });
    const a = await by.session_attach({ waitSeconds: 0 });
    const b = await by.session_attach({ waitSeconds: 0 });
    const res = await by.session_list();
    assert.equal(res.count, 2);
    const ids = res.sessions.map(s => s.sessionId).sort();
    assert.deepEqual(ids, [a.sessionId, b.sessionId].sort());
    assert.equal(res.sessions[0].target, 'local');
    assert.equal(res.sessions[0].capturedBytes, 1);
  });

  it('keeps closed sessions until retention expires', async () => {
    const { by, sessions } = tools({ behavior: { initialOutput: '' } });
    const attach = await by.session_attach({ waitSeconds: 0 });
    sessions[0].emit('shellClose', { exitCode: 4 });
    const kept = await by.session_list();
    assert.equal(kept.count, 1);
    assert.equal(kept.sessions[0].closed, true);
    assert.equal(kept.sessions[0].exitCode, 4);
    assert.equal(kept.sessions[0].running, false);
    assert.equal(attach.sessionId, kept.sessions[0].sessionId);
  });

  it('prunes closed sessions past retentionMs', async () => {
    const { by, sessions } = tools({ behavior: { initialOutput: '' }, retentionMs: 0 });
    await by.session_attach({ waitSeconds: 0 });
    sessions[0].emit('shellClose', { exitCode: 0 });
    const res = await by.session_list();
    assert.equal(res.count, 0);
  });

  it('records disconnect and error events', async () => {
    const { by, sessions } = tools({ behavior: { initialOutput: '' } });
    const attach = await by.session_attach({ waitSeconds: 0 });
    sessions[0].emit('error', { error: 'boom' });
    sessions[0].emit('disconnect', { exitCode: 7 });
    const res = await by.session_list();
    const row = res.sessions.find(s => s.sessionId === attach.sessionId);
    assert.equal(row.closed, true);
    assert.equal(row.exitCode, 7);
    assert.equal(row.lastError, 'boom');
  });
});

describe('session unification', () => {
  it('reads the last N lines with lastN', async () => {
    const { by } = tools({ behavior: { initialOutput: 'l1\nl2\nl3' } });
    const attach = await by.session_attach({ waitSeconds: 0 });
    const res = await by.session_read({ sessionId: attach.sessionId, lastN: 2 });
    assert.equal(res.ok, true);
    assert.equal(res.stdout, 'l2\nl3');
  });

  it('filters and guards sessions by injected owner/chat scope', async () => {
    const registry = new Map();
    const chatA = tools({ registry, owner: 'ai', chatSessionId: 'c1', behavior: { initialOutput: 'x' } });
    const chatB = tools({ registry, owner: 'ai', chatSessionId: 'c2' });
    const attach = await chatA.by.session_attach({ waitSeconds: 0 });

    const list = await chatB.by.session_list();
    assert.equal(list.count, 0);

    const read = await chatB.by.session_read({ sessionId: attach.sessionId });
    assert.equal(read.code, 'ACCESS_DENIED');

    const send = await chatB.by.session_send({ sessionId: attach.sessionId, input: 'x' });
    assert.equal(send.code, 'ACCESS_DENIED');

    const cross = tools({ registry, owner: 'ai', chatSessionId: 'c2', crossSessionAccess: true });
    const crossList = await cross.by.session_list();
    assert.equal(crossList.count, 1);
  });

  it('attaches a profile session through the injected factory', async () => {
    const created = [];
    const { by } = tools({
      createProfileSession: async (profileId) => {
        created.push(profileId);
        return new FakeSession({ initialOutput: 'profile-ready\n' });
      },
    });
    const res = await by.session_attach({ target: 'profile', profileId: 'p1', waitSeconds: 0 });
    assert.equal(res.ok, true);
    assert.equal(res.target, 'profile');
    assert.equal(created[0], 'p1');
    assert.equal(res.stdout, 'profile-ready\n');
  });

  it('requires profileId for a profile target', async () => {
    const { by } = tools({ createProfileSession: async () => new FakeSession() });
    const res = await by.session_attach({ target: 'profile', waitSeconds: 0 });
    assert.equal(res.code, 'PROFILE_ID_REQUIRED');
  });
});

describe('#339 sessionAttach async-path hardening', () => {
  it('does not leak an unhandled rejection when removeAllListeners rejects (#339)', async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const { by } = tools({
        createLocalSession: () => {
          const session = new FakeSession({ initialOutput: 'x' });
          // Pre-#338 connector proxies returned an RPC promise from
          // removeAllListeners; its rejection used to escape closeSession's
          // synchronous try/catch and kill the headless process.
          session.removeAllListeners = async () => {
            throw Object.assign(new Error('proxyTunnel not available'), {
              code: 'PLUGIN_CAPABILITY_NOT_IMPLEMENTED',
            });
          };
          return session;
        },
      });
      const attach = await by.session_attach({ waitSeconds: 0 });
      assert.equal(attach.ok, true);
      const closed = await by.session_close({ sessionId: attach.sessionId });
      assert.equal(closed.ok, true);
      assert.equal(closed.closed, true);
      await sleep(50);
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('subscribes through session.subscribe when .on is absent (#338 fallback)', async () => {
    let handlers = null;
    const session = new FakeSession({ initialOutput: '' });
    session.on = undefined;
    session.subscribe = (map) => { handlers = map; };
    session.connect = async () => { handlers.output({ data: 'via-subscribe\n' }); };
    session.write = async (text) => { handlers.output({ data: `got:${String(text).trim()}\n` }); return true; };
    const { by } = tools({ createLocalSession: () => session });
    const attach = await by.session_attach({ waitSeconds: 0 });
    assert.equal(attach.ok, true);
    assert.equal(attach.stdout, 'via-subscribe\n');
    const sent = await by.session_send({ sessionId: attach.sessionId, input: 'hi', waitSeconds: 0 });
    assert.equal(sent.stdout, 'got:hi\n');
  });
});

// ── #338: real out-of-process terminal session through the connector registry ──
function makeChildSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-attach-child-'));
  const home = path.join(root, 'home');
  const appRoot = path.join(root, 'app', 'back');
  const bundledDir = path.join(root, 'app', 'plugins');
  const externalDir = path.join(home, '.yaet', 'plugins');
  fs.mkdirSync(appRoot, { recursive: true });
  fs.mkdirSync(bundledDir, { recursive: true });
  fs.mkdirSync(externalDir, { recursive: true });
  process.env.YAET_HOME = home;
  return { root, home, appRoot, bundledDir, externalDir };
}

const ATTACH_FIXTURE_BACKEND = `
const { EventEmitter } = require('events');
class FakeTerm extends EventEmitter {
  constructor(log, config) { super(); this.log = log; this.config = config || null; this._connected = false; }
  async connect() {
    this._connected = true;
    this.emit('output', { data: 'ready$ ' });
  }
  async write(text) {
    if (!this._connected) return false;
    const line = String(text).trim();
    if (line === 'exit') {
      this._connected = false;
      this.emit('output', { data: 'bye' + String.fromCharCode(10) });
      this.emit('shellClose', { exitCode: 7 });
      return true;
    }
    this.emit('output', { data: 'echo:' + line + String.fromCharCode(10) });
    return true;
  }
  async close() {
    if (this._connected) {
      this._connected = false;
      this.emit('shellClose', { exitCode: 0 });
    }
  }
  isAlive() { return this._connected; }
}
module.exports = {
  createRoutes(ctx) {
    ctx.runtimeAPI.registerConnector('TTY_TYPE', (log, config) => new FakeTerm(log, config));
  },
};
`;

describe('#338 session_attach over a real plugin child', () => {
  it('streams real output through session_send/read and records shellClose exitCode', async () => {
    connectorRegistry.resetConnectors();
    resetConnectorOwners();
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    const sandbox = makeChildSandbox();
    const pluginDir = path.join(sandbox.externalDir, 'attach-fixture');
    fs.mkdirSync(path.join(pluginDir, 'backend'), { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'manifest.json'), JSON.stringify({
      id: 'attach-fixture', name: 'Attach Fixture', version: '1.0.0', category: 'TERMINAL',
      profileType: 'TTY_TYPE', enabled: true, ipc: { invoke: [], send: [], on: [] },
    }));
    fs.writeFileSync(path.join(pluginDir, 'backend', 'index.js'), ATTACH_FIXTURE_BACKEND);
    fs.writeFileSync(path.join(sandbox.externalDir, 'enabled.json'), JSON.stringify({ 'attach-fixture': true }));

    const log = { info() {}, warn() {}, error() {}, debug() {} };
    const ipc = {
      handle() {}, on() {}, removeHandler() {}, removeAllListeners() {}, listenerCount() { return 0; },
    };
    const pm = new PluginManager(sandbox.appRoot, log, { ipc, bundledDir: sandbox.bundledDir, externalDir: sandbox.externalDir });
    pm.discover();

    try {
      // loadAll only prepares the lazy connector - no child forked yet, so the
      // session sessionAttach receives is the cold lazy proxy (#338 locus).
      await pm.loadAll({
        logger: log,
        platform: {},
        terminalMap: new Map(),
        sessionRegistry: () => null,
        runtimeAPI: () => ({ registerConnector: (t, f) => connectorRegistry.registerConnector(t, f) }),
        proxyService: () => ({}),
        proxyTunnel: () => null,
        knownHostsService: () => null,
        secretService: () => ({ secrets: [] }),
        expressApp: () => ({}),
        settings: () => ({}),
      });

      const by = Object.fromEntries(createSessionAttachTools({
        registry: new Map(),
        createProfileSession: async () => connectorRegistry.createConnector('TTY_TYPE', log, {}),
      }).map((t) => [t.name, t.handler]));

      const attach = await by.session_attach({ target: 'profile', profileId: 'p1', waitSeconds: 0.5, idleMs: 50 });
      assert.equal(attach.ok, true, JSON.stringify(attach));
      assert.match(attach.stdout, /ready\$ /);
      assert.equal(attach.closed, false);

      const sent = await by.session_send({ sessionId: attach.sessionId, input: 'hello', waitSeconds: 0.5, idleMs: 50 });
      assert.equal(sent.ok, true, JSON.stringify(sent));
      assert.match(sent.stdout, /echo:hello/);

      const exited = await by.session_send({ sessionId: attach.sessionId, input: 'exit', waitSeconds: 0.5, idleMs: 50 });
      assert.equal(exited.closed, true, JSON.stringify(exited));
      assert.equal(exited.exitCode, 7, JSON.stringify(exited));

      // Second attach runs hot (remote connector proxy registered by the
      // started child) - the same event contract must hold there.
      const attach2 = await by.session_attach({ target: 'profile', profileId: 'p1', waitSeconds: 0.5, idleMs: 50 });
      assert.equal(attach2.ok, true, JSON.stringify(attach2));
      const sent2 = await by.session_send({ sessionId: attach2.sessionId, input: 'again', waitSeconds: 0.5, idleMs: 50 });
      assert.match(sent2.stdout, /echo:again/);
      const closed2 = await by.session_close({ sessionId: attach2.sessionId });
      assert.equal(closed2.ok, true);

      await sleep(50);
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      for (const [, plugin] of pm.plugins) {
        if (plugin.runtime) { try { await plugin.runtime.stop(); } catch {} }
      }
      connectorRegistry.resetConnectors();
      resetConnectorOwners();
      fs.rmSync(sandbox.root, { recursive: true, force: true });
    }
  });
});
