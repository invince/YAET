/**
 * #317 - lazy plugin startup in the process runtime.
 *
 * loadAll() must only prepare: no child, no backend require. The first real
 * need forks exactly one child (single-flight), and a failed start stays a
 * failure - it never falls back to the in-process loader.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { PluginManager } = require('./pluginHost');
const registry = require('../connectors/registry');

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-lazy-'));
  const home = path.join(root, 'home');
  const appRoot = path.join(root, 'app', 'back');
  const externalDir = path.join(home, '.yaet', 'plugins');
  fs.mkdirSync(appRoot, { recursive: true });
  fs.mkdirSync(externalDir, { recursive: true });
  process.env.YAET_HOME = home;
  return { root, appRoot, externalDir };
}

function writePlugin(sandbox, manifest, backend) {
  const dir = path.join(sandbox.externalDir, manifest.id);
  fs.mkdirSync(path.join(dir, 'backend'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(path.join(dir, 'backend', 'index.js'), backend);
  fs.writeFileSync(path.join(sandbox.externalDir, 'enabled.json'), JSON.stringify({ [manifest.id]: true }));
}

function makeLog() {
  const calls = [];
  const record = (level) => (...args) => calls.push([level, ...args]);
  return { calls, info: record('info'), warn: record('warn'), error: record('error'), debug: record('debug') };
}

function logText(log) {
  return log.calls.map(([, ...parts]) => parts.join(' ')).join('\n');
}

function makeFakeIpc() {
  const handlers = new Map();
  const listeners = new Map();
  return {
    handlers,
    listeners,
    handle(channel, fn) { handlers.set(channel, fn); },
    on(channel, fn) { listeners.set(channel, fn); },
    removeHandler(channel) { handlers.delete(channel); },
    removeAllListeners(channel) { listeners.delete(channel); },
    listenerCount(channel) { return listeners.has(channel) ? 1 : 0; },
    invoke(channel, data, sender = { id: 7 }) {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`no handler for '${channel}'`);
      return fn({ sender }, data);
    },
  };
}

function manifest(id = 'lazy-fixture') {
  return {
    id,
    name: id,
    version: '1.0.0',
    category: 'TEST',
    profileType: 'LAZY_TYPE',
    enabled: true,
    ipc: { invoke: ['lazy.ping'], send: [], on: [] },
  };
}

const PING_BACKEND = `
const { ipcMain } = require('electron');
module.exports = {
  createRoutes() {
    ipcMain.handle('lazy.ping', async () => process.pid);
  },
};
`;

async function boot(backend = PING_BACKEND, man = manifest()) {
  const sandbox = makeSandbox();
  writePlugin(sandbox, man, backend);
  const log = makeLog();
  const ipc = makeFakeIpc();
  const pm = new PluginManager(sandbox.appRoot, log, { ipc });
  pm.discover();
  await pm.loadAll({ logger: log, platform: {}, terminalMap: new Map() });
  const teardown = async () => {
    await pm.stopAll();
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  };
  return { sandbox, log, ipc, pm, plugin: pm.plugins.get(man.id), teardown };
}

test('loadAll forks nothing; the first IPC need forks one child', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());

  assert.equal(h.plugin.runtime, undefined, 'loadAll must not start a child');
  assert.equal(h.plugin.loaded, false);
  assert.doesNotMatch(logText(h.log), /ready \(pid/);

  const pid = await h.ipc.invoke('lazy.ping');
  assert.equal(pid, h.plugin.runtime.pid);
  assert.equal(h.plugin.loaded, true);
  assert.equal((logText(h.log).match(/ready \(pid/g) || []).length, 1);
});

test('concurrent first needs share one start (single-flight)', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());

  const pids = await Promise.all(Array.from({ length: 8 }, () => h.ipc.invoke('lazy.ping')));
  assert.equal(new Set(pids).size, 1, 'every call must reach the same child');
  assert.equal(pids[0], h.plugin.runtime.pid);
  assert.equal((logText(h.log).match(/ready \(pid/g) || []).length, 1, 'exactly one fork');
});

test('a child that exits before ready fails the caller; no in-process fallback', async (t) => {
  const h = await boot(`
module.exports = {
  createRoutes() {
    process.exit(3);
  },
};
`);
  t.after(() => h.teardown());

  await assert.rejects(
    () => h.ipc.invoke('lazy.ping'),
    (err) => err.code === 'PLUGIN_RUNTIME_START_FAILED' && /exited before ready/.test(err.message),
  );
  assert.equal(h.plugin.loaded, false);
  assert.equal(h.plugin.module, null, 'the backend must never be required in main');
  assert.doesNotMatch(logText(h.log), /Loaded plugin/);
});

test('a child that never becomes ready times out with PLUGIN_RUNTIME_TIMEOUT', { timeout: 20000 }, async (t) => {
  const h = await boot(`
module.exports = {
  createRoutes() {
    // The child awaits this, so it never sends ready and never exits.
    return new Promise(() => {});
  },
};
`);
  t.after(() => h.teardown());

  await assert.rejects(
    () => h.ipc.invoke('lazy.ping'),
    (err) => err.code === 'PLUGIN_RUNTIME_TIMEOUT',
  );
  assert.equal(h.plugin.loaded, false);
  assert.equal(h.plugin.module, null);
});

test('a lazy connector and the started remote connector expose the same behaviour', async (t) => {
  registry.resetConnectors();
  const h = await boot(`
module.exports = {
  createRoutes(ctx) {
    ctx.runtimeAPI.registerConnector('LAZY_TYPE', () => ({
      exec: async (cmd) => 'ran:' + cmd,
    }));
  },
};
`);
  t.after(async () => {
    await h.teardown();
    registry.resetConnectors();
  });

  const cold = registry.createConnector('LAZY_TYPE', h.log, {});
  assert.equal(cold._lazy, true);
  // #338: the cold proxy exposes a local EventEmitter view (subscriptions made
  // before the child exists are forwarded to the real session on start). The
  // old assertion (`typeof on === 'undefined'`) encoded the contract that
  // made session_attach fail with "entry.session.on is not a function".
  assert.equal(typeof cold.on, 'function', 'cold proxy serves .on locally (#338)');
  assert.equal(cold.isAlive(), false, 'status does not start a cold connector');
  await assert.rejects(
    () => cold.nonexistent(),
    (err) => err.code === 'CONNECTOR_METHOD_MISSING',
    'a missing method must refuse, not resolve undefined',
  );
  assert.equal(await cold.exec('cold'), 'ran:cold');

  // Hot: the plugin registered for real, so a fresh lookup is the remote proxy.
  const hot = registry.createConnector('LAZY_TYPE', h.log, {});
  assert.equal(hot.__remoteConnector, true, 'the started type is served by the remote proxy');
  assert.equal(typeof hot.on, 'function', 'same EventEmitter answer as the cold proxy (#338)');
  await assert.rejects(
    () => hot.nonexistent(),
    (err) => err.code === 'CONNECTOR_METHOD_MISSING',
  );
  assert.equal(await hot.exec('hot'), 'ran:hot');
  const { isSessionAlive } = require('./sessionRegistry');
  assert.equal(isSessionAlive(cold), true);
  assert.equal(isSessionAlive(hot), true);
  await h.teardown();
  assert.equal(isSessionAlive(cold), false);
  assert.equal(isSessionAlive(hot), false);
});
