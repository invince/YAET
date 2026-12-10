/**
 * Headless plugin bootstrap (#317): it discovers manifests and reserves lazy
 * connectors / IPC placeholders. It must never require a backend in the main
 * process - that is the whole point of the process runtime.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { bootstrapPlugins, discover } = require('./loader');
const { hasConnector, resetConnectors, listConnectors } = require('../../runtime/connectors/registry');

const BACKEND_THAT_MUST_NOT_LOAD = `
throw new Error('backend was required in the main process');
`;

function makePluginsDir(specs) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-plugins-'));
  for (const spec of specs) {
    const dir = path.join(root, spec.id);
    fs.mkdirSync(path.join(dir, 'backend'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(spec.manifest));
    fs.writeFileSync(path.join(dir, 'backend', 'index.js'), spec.source);
  }
  return root;
}

function manifest(id, over = {}) {
  return {
    id, name: id, version: '1.0.0', category: 'TEST', profileType: id.toUpperCase(), enabled: true, ...over,
  };
}

function withIsolation(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-home-'));
  const previous = process.env.YAET_HOME;
  process.env.YAET_HOME = home;
  try {
    return fn(home);
  } finally {
    if (previous === undefined) delete process.env.YAET_HOME;
    else process.env.YAET_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test('loader: reserves lazy connectors from manifests without requiring a backend', () => withIsolation(() => {
  resetConnectors();
  const dir = makePluginsDir([{
    id: 'lazy-ssh',
    manifest: manifest('lazy-ssh', { profileType: 'SSH_TERMINAL' }),
    source: BACKEND_THAT_MUST_NOT_LOAD,
  }]);
  try {
    const out = bootstrapPlugins({ pluginsDir: dir, ctx: {}, routes: false });
    assert.deepEqual(out.registered, ['SSH_TERMINAL']);
    assert.equal(hasConnector('SSH_TERMINAL'), true, 'a lazy proxy answers synchronously');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    resetConnectors();
  }
}));

test('loader: a manifest without profileType is not registered', () => withIsolation(() => {
  resetConnectors();
  const dir = makePluginsDir([{
    id: 'no-type',
    manifest: manifest('no-type', { profileType: undefined }),
    source: 'module.exports = {};',
  }]);
  try {
    const out = bootstrapPlugins({ pluginsDir: dir, ctx: {}, routes: false });
    assert.deepEqual(out.registered, []);
    assert.equal(hasConnector('NO-TYPE'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    resetConnectors();
  }
}));

test('loader: a disabled plugin is not registered', () => withIsolation(() => {
  resetConnectors();
  const dir = makePluginsDir([{
    id: 'off',
    manifest: manifest('off', { enabled: false }),
    source: 'module.exports = {};',
  }]);
  try {
    const out = bootstrapPlugins({ pluginsDir: dir, ctx: {}, routes: false });
    assert.deepEqual(out.registered, []);
    assert.ok(!hasConnector('OFF'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    resetConnectors();
  }
}));

test('loader: discover ignores directories without backend/index.js', () => {
  const dir = makePluginsDir([{ id: 'with-backend', manifest: manifest('with-backend'), source: '' }]);
  try {
    fs.mkdirSync(path.join(dir, 'frontend-only'), { recursive: true });
    const found = discover(dir).map((p) => p.id);
    assert.deepEqual(found, ['with-backend']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loader: installs IPC placeholders only when an ipcMain is supplied', () => withIsolation(() => {
  resetConnectors();
  const dir = makePluginsDir([{
    id: 'ipc-plugin',
    manifest: manifest('ipc-plugin', {
      profileType: 'IPC_PLUGIN',
      ipc: { invoke: ['plugin.echo'], send: ['plugin.stream'], on: [] },
    }),
    source: BACKEND_THAT_MUST_NOT_LOAD,
  }]);
  const handlers = new Map();
  const listeners = new Map();
  const ipcMain = {
    handle(channel, fn) { handlers.set(channel, fn); },
    on(channel, fn) { listeners.set(channel, fn); },
    removeHandler(channel) { handlers.delete(channel); },
    removeAllListeners(channel) { listeners.delete(channel); },
    listenerCount(channel) { return listeners.has(channel) ? 1 : 0; },
  };
  try {
    bootstrapPlugins({ pluginsDir: dir, ctx: { ipcMain }, routes: true });
    assert.equal(handlers.has('plugin.echo'), true);
    assert.equal(listeners.has('plugin.stream'), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    resetConnectors();
  }
}));

test('loader: the real repo registers the bundled types lazily', () => withIsolation(() => {
  resetConnectors();
  const out = bootstrapPlugins({ ctx: {} });
  assert.ok(out.registered.includes('SSH_TERMINAL'), `registered=${out.registered.join(',')}`);
  assert.ok(out.registered.includes('VNC_REMOTE_DESKTOP'), `registered=${out.registered.join(',')}`);
  assert.ok(listConnectors().includes('SSH_TERMINAL'));
  resetConnectors();
}));
