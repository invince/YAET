/**
 * Contract sweep over the REAL bundled plugin set.
 *
 * Why this file exists: pluginHost used to check `typeof module.register` while
 * every shipped plugin only exported `createRoutes`. All 10 plugins bailed out
 * with a warning that claimed the opposite ("has no createRoutes() function"),
 * so `session.open.terminal.ssh` (and every other plugin IPC channel) was never
 * registered — terminals opened black with no output. Unit specs missed it
 * because every fixture exported `register`, and e2e missed it because the only
 * terminal it opens is the *local* one, which goes through adapter/ipc and
 * never touches plugin routes.
 *
 * This spec loads the real `plugins/*` (no Electron needed: pluginHost has no
 * electron dependency, and the file-explorer backends only need an express-like
 * app). A plugin that stops being loaded, or a host change that stops calling
 * its routes, fails here instead of in a user's terminal.
 */
const test = require('node:test');
const { after } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const os = require('os');

const { PluginManager } = require('./pluginHost');

const REPO = path.join(__dirname, '..', '..', '..', '..');
const BUNDLED = path.join(REPO, 'plugins');

function fakeExpressApp() {
  const app = {};
  for (const m of ['get', 'post', 'put', 'delete', 'patch', 'use', 'all', 'param', 'route', 'listen', 'set']) {
    app[m] = () => app;
  }
  return app;
}

function enabledBundledIds() {
  return fs.readdirSync(BUNDLED)
    .filter((name) => {
      const manifest = path.join(BUNDLED, name, 'manifest.json');
      if (!fs.existsSync(manifest)) return false;
      try {
        return JSON.parse(fs.readFileSync(manifest, 'utf-8')).enabled !== false;
      } catch (_) {
        return false;
      }
    });
}

function readManifest(id) {
  return JSON.parse(fs.readFileSync(path.join(BUNDLED, id, 'manifest.json'), 'utf-8'));
}

// Every manager created here forks real child processes (#310); stop them or the
// runner never drains.
const managers = [];
after(async () => {
  await Promise.all(managers.map((pm) => pm.stopAll()));
});

async function loadRealPlugins() {
  const infos = [];
  const warns = [];
  const errors = [];
  const log = {
    info: (...a) => infos.push(a.join(' ')),
    warn: (...a) => warns.push(a.join(' ')),
    error: (...a) => errors.push(a.join(' ')),
    debug: () => {},
  };

  const registered = [];
  const pm = new PluginManager(path.join(REPO, 'back'), log);
  // Hermetic: never read the developer's ~/.yaet/plugins, and never the
  // user-controlled enabled.json next to it.
  pm.externalDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-no-ext-')), 'plugins');
  pm.enabledListPath = path.join(pm.externalDir, 'enabled.json');
  pm._enabledList = {};

  pm.ipc = {
    on: (c) => registered.push(['on', c]),
    handle: (c) => registered.push(['handle', c]),
    once: (c) => registered.push(['once', c]),
    removeHandler: () => {},
    removeListener: () => {},
    removeAllListeners: () => {},
  };

  pm.discover();
  managers.push(pm);
  await pm.loadAll({
    logger: log,
    platform: {},
    terminalMap: new Map(),
    sessionRegistry: () => null,
    runtimeAPI: () => ({
      registerConnector() {},
      registerConfigResolver() {},
      createConnector: () => ({ connect: async () => {}, close: async () => {} }),
    }),
    proxyService: () => ({}),
    proxyTunnel: () => null,
    knownHostsService: () => null,
    secretService: () => ({}),
    expressApp: () => fakeExpressApp(),
  });

  // #317: loadAll prepares the lazy surface. This suite is about the real
  // bundled backends, so start every enabled one explicitly.
  await Promise.all([...pm.plugins.keys()].map((id) => pm._ensureStarted(id)));

  return { pm, registered, infos, warns, errors };
}

test('real plugins: every enabled bundled plugin loads', async () => {
  const { pm, warns, errors } = await loadRealPlugins();
  const expected = enabledBundledIds();
  assert.ok(expected.length >= 10, `expected the bundled plugin set, found ${expected.length}`);

  const notLoaded = expected.filter((id) => !(pm.plugins.get(id) || {}).loaded);
  assert.deepEqual(notLoaded, [], `plugins failed to load: ${notLoaded.join(', ')}`);

  assert.deepEqual(errors.filter((e) => /Failed to load/.test(e)), []);
  // The 2026-12-05 regression spoke up as a warning and was ignored for a day.
  assert.deepEqual(warns.filter((w) => /createRoutes|register\(\)/.test(w)), []);
});

test('real plugins: declared renderer→main channels are actually registered', async () => {
  const { registered } = await loadRealPlugins();
  const handlers = new Set(registered.filter(([kind]) => kind === 'on').map(([, c]) => c));
  const invokers = new Set(registered.filter(([kind]) => kind === 'handle').map(([, c]) => c));

  const missing = [];
  for (const id of enabledBundledIds()) {
    const ipc = readManifest(id).ipc || {};
    for (const channel of (ipc.send || [])) {
      if (!handlers.has(channel)) missing.push(`${id}: on(${channel})`);
    }
    for (const channel of (ipc.invoke || [])) {
      if (!invokers.has(channel)) missing.push(`${id}: handle(${channel})`);
    }
  }
  assert.deepEqual(missing, [], `declared channels with no handler: ${missing.join(', ')}`);
});

test('real plugins: the SSH tab channels are wired end to end', async () => {
  const { registered } = await loadRealPlugins();
  const channels = registered.map(([, c]) => c);
  for (const channel of ['session.open.terminal.ssh', 'session.close.terminal.ssh', 'session.metrics.ssh']) {
    assert.ok(channels.includes(channel), `${channel} is not registered`);
  }
});
