/**
 * #306 D1-c — terminal and session proxying for out-of-process plugins.
 *
 * A real forked child, the real `Map` the terminal handler uses, and the real
 * `SessionRegistry`. Nothing on the main side is mocked; the fixture only fakes
 * `ipcMain` (as pluginRuntime.spec.js does) so the test can drive the plugin.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { PluginManager } = require('./pluginHost');
const { SessionRegistry } = require('./sessionRegistry');
const { RemoteSession } = require('./pluginRuntime/remoteSession');

const RUNTIME_FLAG = 'YAET_PLUGIN_RUNTIME';

// ── fixtures ───────────────────────────────────────────────────────────
function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-terminal-'));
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

function writeExternalPlugin(sandbox, manifest, backendSource) {
  const dir = path.join(sandbox.externalDir, manifest.id);
  fs.mkdirSync(path.join(dir, 'backend'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(path.join(dir, 'backend', 'index.js'), backendSource);
  fs.writeFileSync(
    path.join(sandbox.externalDir, 'enabled.json'),
    JSON.stringify({ [manifest.id]: true }),
  );
  return dir;
}

function makeLog() {
  const calls = [];
  const record = (level) => (...args) => calls.push([level, ...args]);
  return {
    calls,
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    debug: record('debug'),
  };
}

function makeFakeIpc() {
  const handlers = new Map();
  const listeners = new Map();
  return {
    handlers,
    listeners,
    handle(channel, fn) { handlers.set(channel, fn); },
    on(channel, fn) {
      if (!listeners.has(channel)) listeners.set(channel, new Set());
      listeners.get(channel).add(fn);
    },
    removeHandler(channel) { handlers.delete(channel); },
    removeAllListeners(channel) {
      if (channel === undefined) listeners.clear();
      else listeners.delete(channel);
    },
    listenerCount(channel) {
      return (listeners.get(channel) || new Set()).size;
    },
    invoke(channel, data, sender = { id: 42 }) {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`no handler registered for '${channel}'`);
      return fn({ sender }, data);
    },
  };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await delay(25);
  }
  throw new Error('timed out waiting for condition');
}

const BACKEND_SOURCE = `
const { EventEmitter } = require('events');

module.exports = {
  createRoutes(ctx) {
    const { ipcMain, terminalMap, sessionRegistry } = ctx;
    const registry = typeof sessionRegistry === 'function' ? sessionRegistry() : sessionRegistry;
    const state = {
      input: [],
      resize: [],
      close: 0,
      sessionWrite: [],
      sessionClose: 0,
      sessionResize: [],
      connect: null,
    };

    const session = new EventEmitter();
    session.write = async (data) => { state.sessionWrite.push(String(data)); return true; };
    session.connect = async (opts) => { state.connect = opts; };
    session.close = async () => { state.sessionClose += 1; };
    session.resize = async (cols, rows) => { state.sessionResize.push([cols, rows]); };
    session.isAlive = () => true;

    ipcMain.handle('t.term.register', async (event, data) => {
      terminalMap.set(data.id, {
        type: data.type || 'DOCKER_TERMINAL',
        cols: data.cols,
        rows: data.rows,
        callback: (input, id) => { state.input.push([id, String(input)]); },
        resize: (cols, rows) => { state.resize.push([cols, rows]); },
        close: () => { state.close += 1; },
      });
      return true;
    });
    ipcMain.handle('t.term.local', async (event, id) => {
      const entry = terminalMap.get(id);
      return entry
        ? { cols: entry.cols, rows: entry.rows, hasCallback: typeof entry.callback === 'function' }
        : null;
    });
    ipcMain.handle('t.term.drop', async (event, id) => { terminalMap.delete(id); return true; });
    ipcMain.handle('t.sess.register', async (event, data) => {
      registry.register(data.id, data.type || 'docker', data.owner || 'user', session);
      return true;
    });
    ipcMain.handle('t.sess.unregister', async (event, id) => {
      registry.unregister(id);
      return true;
    });
    ipcMain.handle('t.sess.emit', async (event, data) => {
      session.emit(data.name, data.payload);
      return true;
    });
    ipcMain.handle('t.state', async () => state);
  },
};
`;

const INPROC_SOURCE = `
const { EventEmitter } = require('events');

module.exports = {
  createRoutes(ctx) {
    const registry = typeof ctx.sessionRegistry === 'function'
      ? ctx.sessionRegistry() : ctx.sessionRegistry;
    const session = new EventEmitter();
    session.write = async () => true;
    ctx.terminalMap.set('inproc-term', {
      type: 'INPROC', cols: 10, rows: 5, callback() {},
    });
    registry.register('inproc-sess', 'INPROC', 'user', session);
  },
};
`;

function manifest(id = 'terminal-fixture') {
  return {
    id,
    name: 'Terminal Fixture',
    version: '1.0.0',
    category: 'TEST',
    profileType: 'DOCKER_TERMINAL',
    enabled: true,
    ipc: {
      invoke: [
        't.term.register', 't.term.local', 't.term.drop',
        't.sess.register', 't.sess.unregister', 't.sess.emit', 't.state',
      ],
      send: [],
      on: [],
    },
  };
}

async function boot({ processRuntime = true, backend = BACKEND_SOURCE } = {}) {
  const sandbox = makeSandbox();
  const pluginManifest = manifest();
  writeExternalPlugin(sandbox, pluginManifest, backend);

  const log = makeLog();
  const ipc = makeFakeIpc();
  const terminalMap = new Map();
  const sessionRegistry = new SessionRegistry();

  if (processRuntime) process.env[RUNTIME_FLAG] = 'process';
  else process.env[RUNTIME_FLAG] = 'inproc';

  const pm = new PluginManager(sandbox.appRoot, log, { ipc });
  pm.discover();

  const context = {
    logger: log,
    platform: {},
    terminalMap,
    sessionRegistry: () => sessionRegistry,
    runtimeAPI: () => ({}),
    proxyService: () => ({}),
    proxyTunnel: () => null,
    knownHostsService: () => null,
    secretService: () => ({ secrets: [] }),
    expressApp: () => ({}),
    settings: () => ({}),
  };

  const teardown = async () => {
    for (const [, plugin] of pm.plugins) {
      if (plugin.runtime) {
        try { await plugin.runtime.stop(); } catch {}
      }
    }
    fs.rmSync(sandbox.root, { recursive: true, force: true });
    delete process.env[RUNTIME_FLAG];
  };

  try {
    await pm.loadAll(context);
  } catch (err) {
    await teardown();
    throw err;
  }

  return {
    sandbox,
    pm,
    log,
    ipc,
    terminalMap,
    sessionRegistry,
    plugin: pm.plugins.get(pluginManifest.id),
    teardown,
  };
}

async function state(h) {
  return h.ipc.invoke('t.state');
}

// ── tests ──────────────────────────────────────────────────────────────
test('exposes a terminal proxy entry in the main map', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());

  await h.ipc.invoke('t.term.register', {
    id: 'term-1', type: 'DOCKER_TERMINAL', cols: 100, rows: 30,
  });
  await waitFor(() => h.terminalMap.has('term-1'));

  const entry = h.terminalMap.get('term-1');
  assert.equal(entry.type, 'DOCKER_TERMINAL');
  assert.equal(entry.cols, 100);
  assert.equal(entry.rows, 30);
  assert.equal(entry.__pluginTerminal, 'terminal-fixture');
  assert.equal(typeof entry.callback, 'function');
  assert.equal(typeof entry.resize, 'function');
  assert.equal(typeof entry.close, 'function');
});

test('routes terminal input to the plugin', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());

  await h.ipc.invoke('t.term.register', { id: 'term-2', cols: 80, rows: 24 });
  await waitFor(() => h.terminalMap.has('term-2'));

  h.terminalMap.get('term-2').callback('hello world', 'term-2');
  await waitFor(async () => {
    const s = await state(h);
    return s.input.some(([id, data]) => id === 'term-2' && data === 'hello world');
  });
});

test('routes resize to the plugin', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());

  await h.ipc.invoke('t.term.register', { id: 'term-3', cols: 80, rows: 24 });
  await waitFor(() => h.terminalMap.has('term-3'));

  h.terminalMap.get('term-3').resize(141, 52);
  await waitFor(async () => {
    const s = await state(h);
    return s.resize.some(([cols, rows]) => cols === 141 && rows === 52);
  });
});

test('does not clobber the proxy when the core queues a resize first', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());

  h.terminalMap.set('term-4', { cols: 132, rows: 43 });
  await h.ipc.invoke('t.term.register', { id: 'term-4', cols: 80, rows: 24 });
  await waitFor(() => h.terminalMap.has('term-4'));

  const claimed = h.terminalMap.get('term-4');
  assert.equal(typeof claimed.callback, 'function');
  assert.equal(claimed.cols, 132);
  assert.equal(claimed.rows, 43);

  await waitFor(async () => {
    const local = await h.ipc.invoke('t.term.local', 'term-4');
    return local && local.hasCallback && local.cols === 132 && local.rows === 43;
  });

  h.terminalMap.set('term-4', { cols: 150, rows: 50 });
  const after = h.terminalMap.get('term-4');
  assert.equal(typeof after.callback, 'function', 'queued resize must not overwrite the proxy');
  assert.equal(after.cols, 150);
  assert.equal(after.rows, 50);

  await waitFor(async () => {
    const local = await h.ipc.invoke('t.term.local', 'term-4');
    return local && local.cols === 150 && local.rows === 50;
  });
});

test('closes the plugin terminal and drops the entry', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());

  await h.ipc.invoke('t.term.register', { id: 'term-5', cols: 80, rows: 24 });
  await waitFor(() => h.terminalMap.has('term-5'));

  h.terminalMap.delete('term-5');
  assert.equal(h.terminalMap.has('term-5'), false);

  await waitFor(async () => (await state(h)).close === 1);
  assert.equal(await h.ipc.invoke('t.term.local', 'term-5'), null);
});

test('registers a proxy session in the main registry', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());

  await h.ipc.invoke('t.sess.register', {
    id: 'sess-1', type: 'docker-session', owner: 'alice',
  });
  await waitFor(() => h.sessionRegistry.get('sess-1'));

  const entry = h.sessionRegistry.get('sess-1');
  assert.equal(entry.type, 'docker-session');
  assert.equal(entry.owner, 'alice');
  assert.equal(entry.session.stream, null);
  assert.ok(entry.session instanceof RemoteSession);
  assert.equal(entry.session.isAlive(), true);
});

test('forwards session output into the registry line buffer', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());

  await h.ipc.invoke('t.sess.register', { id: 'sess-2', type: 'docker', owner: 'user' });
  await waitFor(() => h.sessionRegistry.get('sess-2'));

  await h.ipc.invoke('t.sess.emit', { name: 'output', payload: { data: 'first line' } });
  await waitFor(() => (h.sessionRegistry.get('sess-2').buffer || []).some((line) => line.data === 'first line'));
});

test('forwards write and close to the plugin', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());

  await h.ipc.invoke('t.sess.register', { id: 'sess-3', type: 'docker', owner: 'user' });
  await waitFor(() => h.sessionRegistry.get('sess-3'));

  const session = h.sessionRegistry.get('sess-3').session;
  await session.write('typed');
  await session.close();

  const s = await state(h);
  assert.deepEqual(s.sessionWrite, ['typed']);
  assert.equal(s.sessionClose, 1);
});

test('unregisters the session when the plugin asks', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());

  await h.ipc.invoke('t.sess.register', { id: 'sess-4', type: 'docker', owner: 'user' });
  await waitFor(() => h.sessionRegistry.get('sess-4'));

  await h.ipc.invoke('t.sess.unregister', 'sess-4');
  await waitFor(() => !h.sessionRegistry.get('sess-4'));
});

test('cleans up terminals and sessions when the child exits', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());

  await h.ipc.invoke('t.term.register', { id: 'term-6', cols: 80, rows: 24 });
  await h.ipc.invoke('t.sess.register', { id: 'sess-5', type: 'docker', owner: 'user' });
  await waitFor(() => h.terminalMap.has('term-6') && h.sessionRegistry.get('sess-5'));

  h.plugin.runtime.transport.kill('SIGKILL');
  await waitFor(() => h.plugin.loaded === false);
  await waitFor(() => !h.terminalMap.has('term-6') && !h.sessionRegistry.get('sess-5'));
});

test('does not mirror output twice when the plugin re-registers the session', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());

  await h.ipc.invoke('t.sess.register', { id: 'dup-sess', type: 'docker', owner: 'user' });
  await h.ipc.invoke('t.sess.register', { id: 'dup-sess', type: 'docker', owner: 'user' });
  await waitFor(() => h.sessionRegistry.get('dup-sess'));

  const entry = h.sessionRegistry.get('dup-sess');
  entry.buffer.length = 0;

  await h.ipc.invoke('t.sess.emit', { name: 'output', payload: { data: 'hello' } });
  await delay(80);

  const data = entry.buffer.map((item) => item.data);
  assert.deepEqual(data, ['hello'], 'one chunk must arrive once, not twice');
});

test('refuses to proxy a session method outside the allowlist', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());

  await h.ipc.invoke('t.sess.register', { id: 'strict-sess', type: 'docker', owner: 'user' });
  await waitFor(() => h.plugin.runtime._sessions.has('strict-sess'));

  await assert.rejects(
    () => h.plugin.runtime._callSession('strict-sess', 'socket', []),
    /not proxyable/,
  );
});

test('leaves the in-process path untouched when the flag is off', async (t) => {
  const h = await boot({ processRuntime: false, backend: INPROC_SOURCE });
  t.after(() => h.teardown());

  assert.ok(h.plugin.module, 'in-process plugin should expose its module');
  assert.equal(h.plugin.loaded, true);
  assert.equal(h.plugin.runtime, undefined);
  assert.equal(h.terminalMap.has('inproc-term'), true);
  assert.equal(typeof h.terminalMap.get('inproc-term').callback, 'function');
  assert.ok(h.sessionRegistry.get('inproc-sess'));
});
