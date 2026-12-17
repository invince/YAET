/**
 * #306 D1-a — out-of-process external plugin backends.
 *
 * These tests fork a real child process (no mocked transport). Only the main
 * side is faked: `ipcMain`, `shell`, `webContents`, secrets and settings are
 * injected, exactly like the Electron adapter does in production.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { PluginManager } = require('./pluginHost');

// ── fixtures ───────────────────────────────────────────────────────────
function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-runtime-'));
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
  return { calls, info: record('info'), warn: record('warn'), error: record('error'), debug: record('debug') };
}

function logText(log) {
  return log.calls.map(([, ...parts]) => parts.join(' ')).join('\n');
}

function makeFakeIpc() {
  const handlers = new Map();
  const listeners = new Map();
  const removed = [];
  return {
    handlers,
    listeners,
    removed,
    handle(channel, fn) { handlers.set(channel, fn); },
    on(channel, fn) {
      if (!listeners.has(channel)) listeners.set(channel, new Set());
      listeners.get(channel).add(fn);
    },
    removeHandler(channel) {
      handlers.delete(channel);
      removed.push(['removeHandler', channel]);
    },
    removeAllListeners(channel) {
      if (channel === undefined) {
        listeners.clear();
        handlers.clear();
      } else {
        listeners.delete(channel);
      }
      removed.push(['removeAllListeners', channel]);
    },
    listenerCount(channel) {
      return (listeners.get(channel) || new Set()).size;
    },
    invoke(channel, data, sender = { id: 42 }) {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`no handler registered for '${channel}'`);
      return fn({ sender }, data);
    },
    emit(channel, data, sender = { id: 42 }) {
      for (const fn of listeners.get(channel) || []) fn({ sender }, data);
    },
  };
}

function makeShell() {
  const opened = [];
  return {
    opened,
    async openPath(target) {
      opened.push(target);
      return '';
    },
  };
}

function makeWebContents() {
  const sent = [];
  return {
    sent,
    send(channel, payload) {
      sent.push([channel, payload]);
    },
  };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await delay(25);
  }
  throw new Error('timed out waiting for condition');
}

const BACKEND_SOURCE = `
const { ipcMain, shell } = require('electron');

module.exports = {
  createRoutes(ctx) {
    const { logger, projectRequire } = ctx;

    ipcMain.handle('test.pid', async () => process.pid);
    ipcMain.handle('test.keys', async () => Object.keys(ctx));
    ipcMain.handle('test.echo', async (event, data) => ({ echo: data, senderId: event.sender.id }));
    ipcMain.handle('test.electron', async () => ({
      ipcMain: typeof ipcMain.handle,
      shell: typeof shell.openPath,
    }));
    ipcMain.handle('test.shell', async () => shell.openPath('/tmp/yaet-test-target'));
    ipcMain.handle('test.require', async (event, name) => typeof projectRequire(name));
    ipcMain.handle('test.secrets', async () => {
      const svc = ctx.secretService();
      return {
        secrets: svc.secrets,
        allowed: svc.findSecretById('s1'),
        forbidden: svc.findSecretById('s2'),
      };
    });
    ipcMain.handle('test.settings', async () => ctx.settings());
    ipcMain.handle('test.platform', async () => ctx.platform);
    ipcMain.handle('test.stub', async () => {
      try {
        ctx.terminalMap.set('x', 1);
        return { threw: false };
      } catch (err) {
        return { threw: true, code: err.code, message: err.message };
      }
    });
    ipcMain.handle('test.send', async (event) => {
      event.sender.send('allowed.send', { n: 1 });
      event.sender.send('undeclared.send', { n: 2 });
      return 'sent';
    });
    ipcMain.handle('test.undeclared', async () => 'should not be reachable');
    ipcMain.handle('masterkey.match', async () => 'crown jewel');
    ipcMain.on('test.on', async () => {});
  },
};
`;

function baseManifest(over = {}) {
  return {
    id: 'runtime-fixture',
    name: 'Runtime Fixture',
    version: '1.0.0',
    category: 'TEST',
    profileType: 'TEST',
    enabled: true,
    secretTypes: ['LOGIN_PASSWORD'],
    ipc: {
      invoke: [
        'test.pid', 'test.keys', 'test.echo', 'test.electron', 'test.shell',
        'test.require', 'test.secrets', 'test.settings', 'test.platform',
        'test.stub', 'test.send',
      ],
      send: ['allowed.send'],
      on: ['test.on'],
    },
    ...over,
  };
}

async function boot({ manifest = baseManifest(), backend = BACKEND_SOURCE, secrets, settings } = {}) {
  const sandbox = makeSandbox();
  writeExternalPlugin(sandbox, manifest, backend);

  const log = makeLog();
  const ipc = makeFakeIpc();
  const shell = makeShell();
  const webContents = makeWebContents();

  const pm = new PluginManager(sandbox.appRoot, log, {
    ipc,
    shell,
    getWebContents: () => webContents,
  });
  pm.discover();

  const context = {
    logger: log,
    platform: {},
    terminalMap: new Map(),
    sessionRegistry: () => null,
    runtimeAPI: () => ({}),
    proxyService: () => ({}),
    proxyTunnel: () => null,
    knownHostsService: () => null,
    secretService: () => secrets || { secrets: [] },
    expressApp: () => ({}),
    settings: () => settings || {},
  };

  const teardown = async () => {
    for (const [, plugin] of pm.plugins) {
      if (plugin.runtime) {
        try { await plugin.runtime.stop(); } catch {}
      }
    }
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  };

  try {
    await pm.loadAll(context);
  } catch (err) {
    await teardown();
    throw err;
  }

  const plugin = pm.plugins.get(manifest.id);
  return { sandbox, pm, manifest, log, ipc, shell, webContents, context, plugin, teardown };
}

// ── tests ──────────────────────────────────────────────────────────────
test('runs the backend out of process', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());

  const pid = await h.ipc.invoke('test.pid');
  assert.notEqual(pid, process.pid);
  assert.equal(pid, h.plugin.runtime.pid);
  assert.equal(h.plugin.module, null);
  assert.equal(h.plugin.loaded, true);
});

test('gives external plugins exactly the whitelisted keys', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());

  const keys = await h.ipc.invoke('test.keys');
  assert.deepEqual(keys, [
    'logger',
    'platform',
    'terminalMap',
    'sessionRegistry',
    'proxyService',
    'proxyTunnel',
    'knownHostsService',
    'expressApp',
    'settings',
    'ipcMain',
    'secretService',
    'runtimeAPI',
    'projectRequire',
  ]);
  assert.ok(!keys.includes('appRoot'));
});

test('round-trips an invoke channel through the main-side gate', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());

  const result = await h.ipc.invoke('test.echo', { hello: 'world' });
  assert.deepEqual(result, { echo: { hello: 'world' }, senderId: 42 });
});

test('refuses an undeclared channel and registers no handler', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());

  assert.equal(h.ipc.handlers.has('test.undeclared'), false);
  assert.throws(() => h.ipc.invoke('test.undeclared'), /no handler/);
  // First need starts the child; its bootstrap is what tries the channel.
  await h.ipc.invoke('test.pid');
  await waitFor(() => logText(h.log).includes('test.undeclared'));
  assert.match(logText(h.log), /PLUGIN_CHANNEL_DENIED/);
  // The refusal must also land in the audit chain (roadmap §2 acceptance):
  // one decision:deny line keyed by the plugin, carrying the refusal code.
  const auditText = fs.readdirSync(h.sandbox.home, { recursive: true })
    .filter((f) => String(f).endsWith('.log'))
    .map((f) => fs.readFileSync(path.join(h.sandbox.home, f), 'utf8'))
    .join('\n');
  const denyLines = auditText.split('\n').filter((l) => l.includes('PLUGIN_CHANNEL_DENIED'));
  assert.equal(denyLines.length, 1, `expected exactly one audit deny line, got:\n${auditText}`);
  const deny = JSON.parse(denyLines[0]);
  assert.equal(deny.phase, 'decision');
  assert.equal(deny.decision, 'deny');
  assert.equal(deny.caller, `plugin:${h.manifest.id}`);
  assert.equal(deny.policyId, 'PLUGIN_CHANNEL_DENIED');
  assert.equal(deny.args.name, 'handle:test.undeclared');
});

test('refuses a declared crown-jewel channel', async (t) => {
  const manifest = baseManifest({
    ipc: {
      invoke: [...baseManifest().ipc.invoke, 'masterkey.match'],
      send: ['allowed.send'],
      on: ['test.on'],
    },
  });
  const h = await boot({ manifest });
  t.after(() => h.teardown());

  assert.equal(h.ipc.handlers.has('masterkey.match'), false);
  await waitFor(() => logText(h.log).includes('masterkey.match'));
  assert.match(logText(h.log), /PLUGIN_CHANNEL_FORBIDDEN/);
});

test('forwards sender.send only for declared send channels', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());

  await h.ipc.invoke('test.send', {});
  await waitFor(() => logText(h.log).includes('undeclared.send'));

  assert.deepEqual(h.webContents.sent.map(([channel]) => channel), ['allowed.send']);
  assert.deepEqual(h.webContents.sent[0][1], { n: 1 });
  assert.match(logText(h.log), /PLUGIN_SEND_DENIED/);
});

test('allows the host-owned renderer channels for sender.send', async (t) => {
  const h = await boot({
    manifest: baseManifest({
      ipc: { invoke: [...baseManifest().ipc.invoke, 'test.host-channels'], send: ['allowed.send'], on: [] },
    }),
    backend: `
const { ipcMain } = require('electron');

module.exports = {
  createRoutes() {
    ipcMain.handle('test.host-channels', async (event) => {
      event.sender.send('terminal.output', { id: 't1', data: 'hi' });
      event.sender.send('error', { category: 'docker', id: 't1', error: 'boom' });
      return true;
    });
  },
};
`,
  });
  t.after(() => h.teardown());

  await h.ipc.invoke('test.host-channels');
  await waitFor(() => h.webContents.sent.length === 2);
  assert.deepEqual(h.webContents.sent.map(([c]) => c), ['terminal.output', 'error']);
});

test("shims require('electron') so ipcMain and shell work", async (t) => {
  const h = await boot();
  t.after(() => h.teardown());

  assert.deepEqual(await h.ipc.invoke('test.electron'), {
    ipcMain: 'function',
    shell: 'function',
  });

  await h.ipc.invoke('test.shell');
  assert.deepEqual(h.shell.opened, ['/tmp/yaet-test-target']);
});

test('enforces the projectRequire allowlist inside the child', async (t) => {
  const denied = await boot({ manifest: baseManifest({ id: 'rt-nonet' }) });
  t.after(() => denied.teardown());

  await assert.rejects(
    denied.ipc.invoke('test.require', 'net'),
    /privileged builtin/,
  );

  const allowed = await boot({ manifest: baseManifest({ id: 'rt-net', dependencies: ['net'] }) });
  t.after(() => allowed.teardown());

  assert.equal(await allowed.ipc.invoke('test.require', 'net'), 'object');
});

test('cleans up channels when the child exits', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());

  await h.ipc.invoke('test.pid');
  assert.equal(h.ipc.handlers.has('test.pid'), true);
  assert.equal(h.plugin.loaded, true);

  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  h.plugin.runtime.transport.kill('SIGKILL');
  await waitFor(() => h.plugin.loaded === false);
  await delay(50);

  assert.equal(h.ipc.handlers.has('test.pid'), false);
  assert.equal(h.ipc.handlers.has('test.echo'), false);
  assert.equal(h.plugin.loaded, false);
  assert.deepEqual(unhandled, []);
});

test('respawns the child on reload', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());

  await h.ipc.invoke('test.pid');
  const firstPid = h.plugin.runtime.pid;
  assert.ok(firstPid);
  assert.equal(h.ipc.handlers.has('test.pid'), true);

  await h.pm.reloadExternal();

  const reloaded = h.pm.plugins.get(h.manifest.id);
  assert.ok(reloaded);
  assert.equal(reloaded.loaded, true);
  assert.notEqual(reloaded.runtime.pid, firstPid);
  assert.equal(h.ipc.handlers.has('test.pid'), true);
  assert.equal(await h.ipc.invoke('test.pid'), reloaded.runtime.pid);
});

test('a reload does not fork a plugin that was never started (#317)', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());

  // Nothing used the plugin yet: lazy start means no child exists.
  const before = h.pm.plugins.get(h.manifest.id);
  assert.equal(before.loaded, false);
  assert.ok(!before.runtime, 'no child runtime before the first need');

  await h.pm.reloadExternal();

  // The reload must keep it cold AND leave it reachable through its placeholder,
  // otherwise opening the plugin manager in the UI silently boots every backend
  // (which is what turned "on demand" plugins green a few seconds later).
  const after = h.pm.plugins.get(h.manifest.id);
  assert.ok(after, 'plugin is still discovered after the reload');
  assert.equal(after.loaded, false, 'reload must not start an idle plugin');
  assert.ok(!after.runtime, 'reload must not leave a forked child behind');
  assert.equal(h.ipc.handlers.has('test.pid'), true, 'the lazy placeholder is back');

  // …and the first real call still forks it.
  const pid = await h.ipc.invoke('test.pid');
  assert.ok(pid > 0);
  assert.equal(h.pm.plugins.get(h.manifest.id).loaded, true);
});

test('filters secrets by the manifest secretTypes in the main process', async (t) => {
  const secrets = {
    secrets: [
      { id: 's1', name: 'login', type: 'LOGIN_PASSWORD', value: 'allowed' },
      { id: 's2', name: 'other', type: 'PASSWORD_ONLY', value: 'forbidden' },
    ],
  };
  const h = await boot({ secrets });
  t.after(() => h.teardown());

  const result = await h.ipc.invoke('test.secrets');
  assert.equal(result.secrets.length, 1);
  assert.equal(result.secrets[0].id, 's1');
  assert.equal(result.secrets[0].type, 'LOGIN_PASSWORD');
  assert.equal(result.allowed.id, 's1');
  assert.equal(result.forbidden, null);
});

test('removes both the handler and the listener of a channel on exit', async (t) => {
  const sandbox = makeSandbox();
  const manifest = baseManifest({
    id: 'rt-both-kinds',
    ipc: { invoke: ['both.kinds'], send: [], on: ['both.kinds'] },
  });
  writeExternalPlugin(sandbox, manifest, `
const { ipcMain } = require('electron');

module.exports = {
  createRoutes() {
    ipcMain.handle('both.kinds', async () => 'handled');
    ipcMain.on('both.kinds', () => {});
  },
};
`);

  const log = makeLog();
  const ipc = makeFakeIpc();
  const pm = new PluginManager(sandbox.appRoot, log, { ipc });
  pm.discover();
  t.after(async () => {
    for (const [, plugin] of pm.plugins) {
      if (plugin.runtime) { try { await plugin.runtime.stop(); } catch {} }
    }
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  });

  const started = pm.plugins.get('rt-both-kinds');
  await pm.loadAll({ logger: log, platform: {}, terminalMap: new Map() });
  ipc.emit('both.kinds', {});
  await waitFor(() => started.loaded === true);
  await waitFor(() => ipc.handlers.has('both.kinds') && ipc.listenerCount('both.kinds') === 1);

  started.runtime.transport.kill('SIGKILL');
  await waitFor(() => started.loaded === false);
  await waitFor(() => !ipc.handlers.has('both.kinds'));
  await waitFor(() => ipc.listenerCount('both.kinds') === 0);
});

test('accepts an on-listener for a channel declared under ipc.send', async (t) => {
  const sandbox = makeSandbox();
  // docker-terminal does exactly this: the renderer *sends* the channel, the
  // plugin listens with ipcMain.on, so it is declared in manifest.ipc.send.
  const manifest = baseManifest({
    id: 'rt-send-declared',
    ipc: { invoke: [], send: ['legacy.send.declared'], on: [] },
  });
  writeExternalPlugin(sandbox, manifest, `
const { ipcMain } = require('electron');

module.exports = {
  createRoutes() {
    ipcMain.on('legacy.send.declared', () => {});
  },
};
`);

  const log = makeLog();
  const ipc = makeFakeIpc();
  const pm = new PluginManager(sandbox.appRoot, log, { ipc });
  pm.discover();
  t.after(async () => {
    for (const [, plugin] of pm.plugins) {
      if (plugin.runtime) { try { await plugin.runtime.stop(); } catch {} }
    }
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  });

  const started = pm.plugins.get('rt-send-declared');
  await pm.loadAll({ logger: log, platform: {}, terminalMap: new Map() });
  ipc.emit('legacy.send.declared', {});
  await waitFor(() => started.loaded === true);

  assert.equal(started.loaded, true);
  assert.equal(ipc.listenerCount('legacy.send.declared'), 1, 'the listener must be mounted');
  assert.equal(logText(log).includes('PLUGIN_CHANNEL_DENIED'), false);
});

test('refuses to listen on a channel another owner already has', async (t) => {
  const sandbox = makeSandbox();
  const manifest = baseManifest({
    id: 'rt-eavesdrop',
    ipc: { invoke: [], send: [], on: ['core.owned'] },
  });
  writeExternalPlugin(sandbox, manifest, `
const { ipcMain } = require('electron');

module.exports = {
  createRoutes() {
    ipcMain.on('core.owned', () => {});
  },
};
`);

  const log = makeLog();
  const ipc = makeFakeIpc();
  // Somebody else (core, or a bundled plugin) already listens here.
  ipc.on('core.owned', () => {});

  const pm = new PluginManager(sandbox.appRoot, log, { ipc });
  pm.discover();
  t.after(async () => {
    for (const [, plugin] of pm.plugins) {
      if (plugin.runtime) { try { await plugin.runtime.stop(); } catch {} }
    }
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  });

  await pm.loadAll({ logger: log, platform: {}, terminalMap: new Map() });

  assert.equal(ipc.listenerCount('core.owned'), 1, 'the original listener is untouched');
  await waitFor(() => logText(log).includes('PLUGIN_CHANNEL_TAKEN'));
});

test('does not hand the master key to the plugin process', async (t) => {
  const sandbox = makeSandbox();
  const manifest = baseManifest({ id: 'rt-env', ipc: { invoke: ['test.env'], send: [], on: [] } });
  writeExternalPlugin(sandbox, manifest, `
module.exports = {
  createRoutes() {},
};
`);
  const log = makeLog();
  const ipc = makeFakeIpc();
  process.env.YAET_MASTER_KEY = 'should-not-cross';
  const pm = new PluginManager(sandbox.appRoot, log, { ipc });
  pm.discover();
  t.after(async () => {
    for (const [, plugin] of pm.plugins) {
      if (plugin.runtime) { try { await plugin.runtime.stop(); } catch {} }
    }
    fs.rmSync(sandbox.root, { recursive: true, force: true });
    delete process.env.YAET_MASTER_KEY;
  });

  const started = pm.plugins.get('rt-env');
  await pm.loadAll({ logger: log, platform: {}, terminalMap: new Map() });
  await ipc.invoke('test.env').catch(() => {});
  assert.equal(started.loaded, true);

  if (process.platform !== 'linux') return; // /proc is Linux-only

  // Read the child's own environment, not the parent's.
  const raw = fs.readFileSync(`/proc/${started.runtime.pid}/environ`, 'utf8');
  const entries = raw.split('\0').filter(Boolean);
  assert.equal(entries.some((kv) => kv.startsWith('YAET_MASTER_KEY=')), false);
  assert.equal(entries.some((kv) => kv.startsWith('YAET_PLUGIN_ID=rt-env')), true);
});

test('runs external plugin backends out of process by default', async (t) => {

  const sandbox = makeSandbox();
  const manifest = {
    id: 'default-mode-fixture',
    name: 'Default Mode Fixture',
    version: '1.0.0',
    category: 'TEST',
    profileType: 'TEST',
    ipc: { invoke: ['default.pid'], send: [], on: [] },
  };
  writeExternalPlugin(sandbox, manifest, `
const { ipcMain } = require('electron');
module.exports = {
  createRoutes() {
    ipcMain.handle('default.pid', async () => process.pid);
  },
};
`);

  const log = makeLog();
  const ipc = makeFakeIpc();
  const pm = new PluginManager(sandbox.appRoot, log, { ipc });
  pm.discover();
  t.after(async () => {
    const plugin = pm.plugins.get('default-mode-fixture');
    if (plugin && plugin.runtime) { try { await plugin.runtime.stop(); } catch {} }
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  });

  await pm.loadAll({ logger: log, platform: {}, terminalMap: new Map() });
  const plugin = pm.plugins.get('default-mode-fixture');
  assert.equal(plugin.loaded, false, 'loadAll must not fork the child');

  assert.notEqual(await ipc.invoke('default.pid'), process.pid);
  assert.equal(plugin.loaded, true);
  assert.equal(plugin.module, null, 'the default mode must not require the backend in main');
  assert.match(logText(log), /external plugin runtime: process/);
});

test('leaves the in-process path untouched when the constructor disables the process runtime', async (t) => {

  const sandbox = makeSandbox();
  const manifest = {
    id: 'inproc-fixture',
    name: 'Inproc Fixture',
    version: '1.0.0',
    category: 'TEST',
    profileType: 'TEST',
    ipc: { invoke: ['inproc.echo'], send: [], on: [] },
  };
  writeExternalPlugin(sandbox, manifest, `
module.exports = {
  createRoutes(ctx) {
    ctx.ipcMain.handle('inproc.echo', async (event, data) => ({ ok: true, data }));
  },
};
`);

  const log = makeLog();
  const ipc = makeFakeIpc();
  const pm = new PluginManager(sandbox.appRoot, log, { ipc, processRuntime: false });
  pm.discover();
  t.after(async () => {
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  });

  await pm.loadAll({
    logger: log,
    platform: {},
    terminalMap: new Map(),
    sessionRegistry: () => null,
    runtimeAPI: () => ({}),
    proxyService: () => ({}),
    proxyTunnel: () => null,
    knownHostsService: () => null,
    secretService: () => ({ secrets: [] }),
    expressApp: () => ({}),
    settings: () => ({}),
  });

  const plugin = pm.plugins.get('inproc-fixture');
  assert.ok(plugin.module, 'in-process plugin should expose its module');
  assert.equal(plugin.loaded, true);
  assert.equal(plugin.runtime, undefined);
  assert.deepEqual(await ipc.invoke('inproc.echo', { a: 1 }), { ok: true, data: { a: 1 } });
});
// ── hang fixture (#306 DoD: a stuck plugin must not drag the app down) ──
const HANGING_BACKEND_SOURCE = `
const { ipcMain } = require('electron');

module.exports = {
  createRoutes() {
    ipcMain.handle('test.pid', async () => process.pid);
    // Once ready is out, freeze the event loop for 30s. A busy loop means
    // the child can neither receive nor process the host's shutdown message —
    // the only way the shutdown case (process.exit(0)) in child.js is missed,
    // and exactly why stop() SIGKILLs after the 2s grace window.
    setTimeout(() => {
      const until = Date.now() + 30000;
      while (Date.now() < until) { /* block */ }
    }, 50);
  },
};
`;

test('SIGKILLs a hung child after the 2s grace window instead of waiting forever', async (t) => {
  const h = await boot({ backend: HANGING_BACKEND_SOURCE });
  t.after(() => h.teardown());

  await h.ipc.invoke('test.pid');
  const runtime = h.plugin.runtime;
  assert.ok(runtime.pid);

  // Give the child time to enter its busy loop (starts 50ms after ready).
  await delay(250);

  // Observe how the child actually dies. transport.onExit appends, so this
  // observer fires alongside stop()'s own exit listener.
  let exitInfo = null;
  runtime.transport.onExit((code, signal) => { exitInfo = { code, signal }; });

  const startedAt = Date.now();
  await runtime.stop();
  const elapsed = Date.now() - startedAt;

  // stop() must not hang: while the loop is blocked the shutdown message is
  // unreachable, so the 2s timeout has to win the race against `exited`.
  assert.ok(elapsed >= 1900, `stop() returned in ${elapsed}ms, expected the ~2000ms grace window`);
  assert.ok(elapsed < 8000, `stop() waited ${elapsed}ms — it must not wait out a hung child`);

  // The hung child was killed, not shut down politely: SIGKILL, not exit(0).
  await waitFor(() => exitInfo !== null, 3000);
  assert.equal(exitInfo.signal, 'SIGKILL');
  assert.equal(exitInfo.code, null);

  // The app side is cleaned up even though the child never said goodbye.
  assert.equal(h.ipc.handlers.has('test.pid'), false);
  assert.equal(h.plugin.loaded, false);
});
