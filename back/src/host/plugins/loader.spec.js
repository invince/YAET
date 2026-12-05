const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { bootstrapPlugins, discover } = require('./loader');
const { hasConnector, createConnector, resetConnectors, listConnectors } = require('../../runtime/connectors/registry');

function makePluginsDir(specs) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-plugins-'));
  for (const spec of specs) {
    const dir = path.join(root, spec.id, 'backend');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.js'), spec.source);
  }
  return root;
}

const FINAL_PLUGIN = `
module.exports = {
  id: 'fake-ssh',
  profileTypes: ['SSH_TERMINAL'],
  createConnector(ctx) {
    return (log, config) => ({ kind: 'ssh', sawCtx: Boolean(ctx && ctx.marker), config });
  },
  createRoutes(ctx) {
    globalThis.__fakeRoutes = (globalThis.__fakeRoutes || 0) + 1;
  },
};
`;

const LEGACY_PLUGIN = `
module.exports = { register(ctx) { globalThis.__legacy = true; } };
`;

test('loader: registers createConnector factories for the declared profile types', () => {
  resetConnectors();
  const dir = makePluginsDir([{ id: 'ssh-terminal', source: FINAL_PLUGIN }]);
  try {
    const out = bootstrapPlugins({ pluginsDir: dir, ctx: { marker: true }, routes: false });
    assert.deepEqual(out.registered, ['SSH_TERMINAL']);
    assert.equal(hasConnector('SSH_TERMINAL'), true);
    const session = createConnector('SSH_TERMINAL', null, { host: 'h' });
    assert.equal(session.kind, 'ssh');
    assert.equal(session.sawCtx, true, 'ctx must reach createConnector');
    assert.deepEqual(session.config, { host: 'h' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    resetConnectors();
  }
});

test('loader: createRoutes only runs when asked (GUI) — headless stays transport free', () => {
  resetConnectors();
  delete globalThis.__fakeRoutes;
  const dir = makePluginsDir([{ id: 'ssh-terminal', source: FINAL_PLUGIN }]);
  try {
    bootstrapPlugins({ pluginsDir: dir, ctx: { marker: true }, routes: false });
    assert.equal(globalThis.__fakeRoutes, undefined, 'no IPC in headless mode');

    delete require.cache[require.resolve(path.join(dir, 'ssh-terminal', 'backend', 'index.js'))];
    bootstrapPlugins({ pluginsDir: dir, ctx: { ipcMain: {} } });
    assert.equal(globalThis.__fakeRoutes, 1, 'routes run once for the host');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    resetConnectors();
    delete globalThis.__fakeRoutes;
  }
});

test('loader: a plugin without a capability is skipped, not crashed on', () => {
  resetConnectors();
  const dir = makePluginsDir([{ id: 'old-plugin', source: LEGACY_PLUGIN }]);
  try {
    const out = bootstrapPlugins({ pluginsDir: dir, ctx: {}, routes: false });
    assert.deepEqual(out.registered, []);
    assert.match(out.skipped.join(' '), /old-plugin \(no capability/);
    assert.deepEqual(listConnectors(), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    resetConnectors();
  }
});

test('loader: a plugin without profileTypes is skipped with a reason', () => {
  resetConnectors();
  const dir = makePluginsDir([{ id: 'no-types', source: 'module.exports = { createConnector: () => () => ({}) };' }]);
  try {
    const out = bootstrapPlugins({ pluginsDir: dir, ctx: {}, routes: false });
    assert.deepEqual(out.registered, []);
    assert.match(out.skipped.join(' '), /no-types \(no profileTypes declared\)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    resetConnectors();
  }
});

test('loader: discover ignores directories without backend/index.js', () => {
  const dir = makePluginsDir([{ id: 'with-backend', source: FINAL_PLUGIN }]);
  try {
    fs.mkdirSync(path.join(dir, 'frontend-only'), { recursive: true });
    const found = discover(dir).map((p) => p.id);
    assert.deepEqual(found, ['with-backend']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loader: the real repo ships ssh-terminal in the final shape', () => {
  resetConnectors();
  const out = bootstrapPlugins({ ctx: {} });
  assert.ok(out.registered.includes('SSH_TERMINAL'), `registered=${out.registered.join(',')}`);
  const session = createConnector('SSH_TERMINAL', { info() {}, warn() {}, error() {}, debug() {} });
  assert.equal(typeof session.connect, 'function');
  assert.equal(typeof session.exec, 'function');
  resetConnectors();
});


test('adapter layer no longer requires ssh or scp plugins (registry only)', () => {
  const fs2 = require('node:fs');
  const path2 = require('node:path');
  const adapterDir = path2.join(__dirname, '..', '..', 'adapter');

  const walk = (dir) => {
    const out = [];
    for (const entry of fs2.readdirSync(dir, { withFileTypes: true })) {
      const full = path2.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walk(full));
      else if (entry.name.endsWith('.js') && !entry.name.endsWith('.spec.js')) out.push(full);
    }
    return out;
  };

  const offenders = walk(adapterDir)
    .filter((f) => /require\(\s*['"][^'"]*plugins\/(?:ssh-terminal|scp-file-explorer)/.test(fs2.readFileSync(f, 'utf8')))
    .map((f) => path2.relative(adapterDir, f));

  assert.deepEqual(offenders, [], `adapter still requires a migrated plugin: ${offenders.join(', ')}`);
});


test('loader: desktop plugins register through createDesktop, not createConnector', () => {
  const { hasDesktop, createDesktop, hasConnector, resetConnectors: reset } = require('../../runtime/connectors/registry');
  reset();
  const dir = makePluginsDir([{
    id: 'fake-vnc',
    source: `module.exports = { id:'fake-vnc', profileTypes:['VNC_REMOTE_DESKTOP'],
      createDesktop(ctx) { return (log, cfg) => ({ kind:'vnc', cfg, sawCtx: Boolean(ctx && ctx.marker) }); } };`,
  }]);
  try {
    const out = bootstrapPlugins({ pluginsDir: dir, ctx: { marker: true }, routes: false });
    assert.deepEqual(out.registered, ['VNC_REMOTE_DESKTOP (desktop)']);
    assert.equal(hasDesktop('VNC_REMOTE_DESKTOP'), true);
    assert.equal(hasConnector('VNC_REMOTE_DESKTOP'), false, 'desktops must not masquerade as connectors');
    assert.deepEqual(createDesktop('VNC_REMOTE_DESKTOP', null, { host: 'h' }).cfg, { host: 'h' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    reset();
  }
});

test('loader: the real repo splits desktops from connectors', () => {
  const { hasDesktop, hasConnector, resetConnectors: reset } = require('../../runtime/connectors/registry');
  reset();
  const out = bootstrapPlugins({ ctx: {} });
  try {
    assert.ok(hasDesktop('VNC_REMOTE_DESKTOP'), 'VNC should be a desktop capability');
    assert.equal(hasConnector('VNC_REMOTE_DESKTOP'), false);
    assert.equal(hasConnector('RDP_REMOTE_DESKTOP'), false, 'RDP desktop is IPC-driven, not a factory');
    assert.ok(out.registered.includes('VNC_REMOTE_DESKTOP (desktop)'), out.registered.join(','));
    // shells stay connectors
    assert.ok(hasConnector('SSH_TERMINAL'));
    assert.ok(hasConnector('TELNET_TERMINAL'));
  } finally {
    reset();
  }
});


test('loader: the shipped ext-plugins-example set follows the current contract', () => {
  const path2 = require('node:path');
  const { hasConnector, hasDesktop, resetConnectors: reset } = require('../../runtime/connectors/registry');
  reset();
  try {
    const out = bootstrapPlugins({
      pluginsDir: path2.join(__dirname, '..', '..', '..', '..', 'ext-plugins-example'),
      ctx: {},
    });
    assert.deepEqual(out.skipped, [], `examples must not be on the legacy path: ${out.skipped.join(', ')}`);
    assert.ok(hasConnector('S3_FILE_EXPLORER'));
    assert.ok(hasConnector('WEBDAV_FILE_EXPLORER'));
    assert.ok(hasDesktop('SPICE_REMOTE_DESKTOP'), 'spice is a desktop, not a connector');
    assert.equal(hasConnector('SPICE_REMOTE_DESKTOP'), false);
  } finally {
    reset();
  }
});

// Regression (#271 / #272 / #273): the headless bootstrap must hand plugins the
// stateful runtime services as working factories. A missing `require` in the
// loader stayed invisible until a real session dialled, so pin it here.
test('loader: injects resolvable proxyTunnel + knownHostsService factories', () => {
  resetConnectors();
  try {
    bootstrapPlugins({ ctx: {}, routes: false });
    const silent = { info() {}, warn() {}, error() {}, debug() {} };

    const ssh = createConnector('SSH_TERMINAL', silent, {});
    const knownHosts = ssh._knownHostsSvc();
    assert.equal(typeof knownHosts.verify, 'function');
    assert.equal(typeof knownHosts.filePath(), 'string');
    assert.equal(typeof ssh._proxyService().createProxyConnection, 'function');

    const telnet = createConnector('TELNET_TERMINAL', silent, {});
    assert.equal(typeof telnet._proxyService().createProxyConnection, 'function');
  } finally {
    resetConnectors();
  }
});

test('loader: an explicit ctx service wins over the default', () => {
  resetConnectors();
  const marker = { verify: () => 'MATCH' };
  try {
    bootstrapPlugins({ ctx: { knownHostsService: marker }, routes: false });
    const silent = { info() {}, warn() {}, error() {}, debug() {} };
    const ssh = createConnector('SSH_TERMINAL', silent, {});
    assert.equal(ssh._knownHostsSvc(), marker);
  } finally {
    resetConnectors();
  }
});
