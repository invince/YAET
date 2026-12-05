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

  it('infers ssh for manual credentials and returns resolved fields', async () => {
    const { by, sessions } = tools({ behavior: { initialOutput: '' } });
    const res = await by.session_attach({
      host: 'h', username: 'u', port: 2222, waitSeconds: 0,
    });
    assert.equal(res.target, 'ssh');
    assert.equal(res.host, 'h');
    assert.equal(res.username, 'u');
    assert.equal(res.port, 2222);
    assert.equal(sessions[0].config.host, 'h');
    assert.equal(sessions[0].config.username, 'u');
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
