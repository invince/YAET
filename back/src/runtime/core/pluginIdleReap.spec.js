/**
 * #319 - idle reaping of plugin child processes.
 *
 * A backend that is completely idle for the configured threshold is stopped
 * through the ordinary stop() path and forked again on the next need. The
 * four idle conditions (sessions, in-flight work, subscriptions, pending
 * calls) each postpone the reap, a request racing the reap never hangs, and
 * the restarted child starts from a clean state (no replay).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { PluginManager } = require('./pluginHost');
const { SessionRegistry } = require('./sessionRegistry');
const registry = require('../connectors/registry');

const THRESHOLD_SECONDS = 0.1;

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-reap-'));
  const home = path.join(root, 'home');
  const appRoot = path.join(root, 'app', 'back');
  const externalDir = path.join(home, '.yaet', 'plugins');
  fs.mkdirSync(appRoot, { recursive: true });
  fs.mkdirSync(externalDir, { recursive: true });
  process.env.YAET_HOME = home;
  return { root, appRoot, externalDir };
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
    on(channel, fn) {
      if (!listeners.has(channel)) listeners.set(channel, new Set());
      listeners.get(channel).add(fn);
    },
    removeHandler(channel) { handlers.delete(channel); },
    removeAllListeners(channel) { listeners.delete(channel); },
    listenerCount(channel) { return (listeners.get(channel) || new Set()).size; },
    invoke(channel, data, sender = { id: 7 }) {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`no handler for '${channel}'`);
      return fn({ sender }, data);
    },
  };
}

const BACKEND = `
const { ipcMain } = require('electron');
module.exports = {
  createRoutes(ctx) {
    ipcMain.handle('reap.pid', async () => process.pid);
    ipcMain.handle('reap.slow', async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      return process.pid;
    });
    ipcMain.handle('reap.openSession', async () => {
      ctx.sessionRegistry.register('reap-session', 'TEST', 'plugin', { on() {} });
      return 'opened';
    });
    ipcMain.handle('reap.closeSession', async () => {
      ctx.sessionRegistry.unregister('reap-session');
      return 'closed';
    });
    ipcMain.on('reap.event', () => {});
  },
};
`;

function manifest(id = 'reap-fixture') {
  return {
    id,
    name: id,
    version: '1.0.0',
    category: 'TEST',
    profileType: 'REAP_TYPE',
    enabled: true,
    ipc: { invoke: ['reap.pid', 'reap.slow', 'reap.openSession', 'reap.closeSession'], send: [], on: ['reap.event'] },
  };
}

function writePlugin(sandbox, man, backend = BACKEND) {
  const dir = path.join(sandbox.externalDir, man.id);
  fs.mkdirSync(path.join(dir, 'backend'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(man, null, 2));
  fs.writeFileSync(path.join(dir, 'backend', 'index.js'), backend);
  fs.writeFileSync(path.join(sandbox.externalDir, 'enabled.json'), JSON.stringify({ [man.id]: true }));
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await delay(25);
  }
  throw new Error('timed out waiting for condition');
}

async function boot({
  settings = { general: { pluginIdleReapSeconds: THRESHOLD_SECONDS } },
  man = manifest(),
  backend = BACKEND,
} = {}) {
  const sandbox = makeSandbox();
  writePlugin(sandbox, man, backend);
  const log = makeLog();
  const ipc = makeFakeIpc();
  const sessionRegistry = new SessionRegistry();
  const pm = new PluginManager(sandbox.appRoot, log, { ipc });
  pm.discover();
  const context = {
    logger: log,
    platform: {},
    terminalMap: new Map(),
    sessionRegistry: () => sessionRegistry,
    settings: () => settings,
  };
  await pm.loadAll(context);
  const plugin = pm.plugins.get(man.id);
  const teardown = async () => {
    await pm.stopAll();
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  };
  return { sandbox, log, ipc, pm, plugin, sessionRegistry, teardown };
}

test('reaps an idle backend and forks a fresh child on the next need', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());

  const firstPid = await h.ipc.invoke('reap.pid');
  assert.equal(h.plugin.loaded, true);

  await waitFor(() => h.plugin.runtime === null);
  assert.equal(h.plugin.loaded, false);
  assert.match(logText(h.log), /Reaped idle plugin reap-fixture/);

  const secondPid = await h.ipc.invoke('reap.pid');
  assert.notEqual(secondPid, firstPid, 'the restarted backend is a new child');
  assert.equal(h.plugin.loaded, true);
  assert.equal(h.plugin.runtime.pid, secondPid);
});

test('activity restarts the idle clock instead of reaping', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());

  await h.ipc.invoke('reap.pid');
  const deadline = Date.now() + 4 * THRESHOLD_SECONDS * 1000;
  while (Date.now() < deadline) {
    await h.ipc.invoke('reap.pid');
    await delay(THRESHOLD_SECONDS * 1000 / 2);
  }
  assert.notEqual(h.plugin.runtime, null, 'a backend touched regularly stays up');
  assert.doesNotMatch(logText(h.log), /Reaped idle plugin/);
});

test('an in-flight request postpones the reap', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());

  const slow = h.ipc.invoke('reap.slow');
  await delay(THRESHOLD_SECONDS * 1000 * 2);
  assert.notEqual(h.plugin.runtime, null, 'a pending call is not idle');

  await slow;
  await waitFor(() => h.plugin.runtime === null);
});

test('an open session postpones the reap until it disconnects', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());

  await h.ipc.invoke('reap.openSession');
  await delay(THRESHOLD_SECONDS * 1000 * 2);
  assert.notEqual(h.plugin.runtime, null);
  assert.ok(h.sessionRegistry.get('reap-session'));

  await h.ipc.invoke('reap.closeSession');
  await waitFor(() => h.plugin.runtime === null);
});

test('an extra renderer subscription postpones the reap', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());

  await h.ipc.invoke('reap.pid');
  const channel = 'reap.event';
  const extra = () => {};
  h.ipc.on(channel, extra);

  await delay(THRESHOLD_SECONDS * 1000 * 2);
  assert.notEqual(h.plugin.runtime, null, 'the placeholder alone is not a subscriber');

  h.ipc.listeners.get(channel).delete(extra);
  await waitFor(() => h.plugin.runtime === null);
});

test('a need that arrives during the reap waits and starts a fresh child', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());

  const firstPid = await h.ipc.invoke('reap.pid');
  const runtime = h.plugin.runtime;

  // Hold the stop open so the request below is guaranteed to arrive mid-reap.
  const realStop = runtime.stop.bind(runtime);
  let release;
  runtime.stop = (options) => new Promise((resolve, reject) => {
    release = () => realStop(options).then(resolve, reject);
  });

  h.pm._maybeReap(h.plugin.manifest.id);
  assert.equal(h.plugin.reaping, true);
  assert.equal(h.plugin.loaded, false);

  const raced = h.ipc.invoke('reap.pid');
  release();

  const secondPid = await raced;
  assert.notEqual(secondPid, firstPid);
  assert.equal(h.plugin.loaded, true);
});

test('a restarted child does not replay the old session', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());

  await h.ipc.invoke('reap.openSession');
  const oldEntry = h.sessionRegistry.get('reap-session');
  assert.ok(oldEntry);

  await h.ipc.invoke('reap.closeSession');
  await waitFor(() => h.plugin.runtime === null);
  assert.equal(h.sessionRegistry.get('reap-session'), undefined, 'old session is cleaned up on reap');

  await h.ipc.invoke('reap.openSession');
  const newEntry = h.sessionRegistry.get('reap-session');
  assert.ok(newEntry);
  assert.notEqual(newEntry.session, oldEntry.session, 'the new child starts from a clean state');
});

test('a threshold of 0 disables reaping', async (t) => {
  const h = await boot({ settings: { general: { pluginIdleReapSeconds: 0 } } });
  t.after(() => h.teardown());

  await h.ipc.invoke('reap.pid');
  await delay(THRESHOLD_SECONDS * 1000 * 2);
  assert.notEqual(h.plugin.runtime, null);
  assert.doesNotMatch(logText(h.log), /Reaped idle plugin/);
});

test('an explicit setting overrides the default', async (t) => {
  const h = await boot({ settings: { general: { pluginIdleReapSeconds: 0.05 } } });
  t.after(() => h.teardown());

  await h.ipc.invoke('reap.pid');
  await waitFor(() => h.plugin.runtime === null, 3000);
});

test('reaping re-arms the lazy connector so the next call forks again', async (t) => {
  registry.resetConnectors();
  const backend = `
const { ipcMain } = require('electron');
module.exports = {
  createRoutes(ctx) {
    ipcMain.handle('reap.pid', async () => process.pid);
    ctx.runtimeAPI.registerConnector('REAP_TYPE', () => ({ exec: async () => process.pid }));
  },
};
`;
  const h = await boot({
    man: { ...manifest(), ipc: { invoke: ['reap.pid'], send: [], on: [] } },
    backend,
  });
  t.after(async () => {
    await h.teardown();
    registry.resetConnectors();
  });

  const firstPid = await h.ipc.invoke('reap.pid');
  assert.equal(registry.isLazy('REAP_TYPE'), false, 'the running backend owns the type');

  await waitFor(() => h.plugin.runtime === null);
  assert.equal(registry.isLazy('REAP_TYPE'), true, 'the dead child is behind a lazy proxy again');

  const secondPid = await registry.createConnector('REAP_TYPE', h.log, {}).exec();
  assert.notEqual(secondPid, firstPid);
});
