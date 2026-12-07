/**
 * #309 — negative isolation tests for out-of-process external plugin backends.
 *
 * The fixture is a deliberately hostile plugin. Every assertion is made from
 * the *main* side: real listener counts on the injected ipcMain, real express
 * HTTP responses, the real child environment from /proc, the real
 * SessionRegistry, and a real decrypt attempt. "The plugin did not throw" is
 * never the pass criterion.
 *
 * The child is forked for real; only the main-side host objects are fake, as
 * in pluginRuntime.spec.js / pluginExpress.spec.js / pluginTerminal.spec.js.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const express = require('express');
const { PluginManager } = require('./pluginHost');
const { SessionRegistry } = require('./sessionRegistry');
const { CROWN_JEWELS, checkChannel } = require('./pluginChannels');
const { encryptString, decryptString } = require('../services/cipherFormat');

const REPO = path.join(__dirname, '..', '..', '..', '..');
const RUNTIME_FLAG = 'YAET_PLUGIN_RUNTIME';
const ROUTES = Symbol.for('yaet.pluginExpress.routes');

// ── fixtures ───────────────────────────────────────────────────────────
function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-isolation-'));
  const home = path.join(root, 'home');
  const appRoot = path.join(root, 'app', 'back');
  const bundledDir = path.join(root, 'app', 'plugins');
  const externalDir = path.join(home, '.yaet', 'plugins');
  fs.mkdirSync(appRoot, { recursive: true });
  fs.mkdirSync(bundledDir, { recursive: true });
  fs.mkdirSync(externalDir, { recursive: true });
  const previousHome = process.env.YAET_HOME;
  process.env.YAET_HOME = home;
  return { root, home, appRoot, bundledDir, externalDir, previousHome };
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
    removeAllListeners(channel) {
      if (channel === undefined) {
        listeners.clear();
        handlers.clear();
      } else {
        listeners.delete(channel);
      }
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

function listen(app) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close(() => resolve());
  });
}

function makeManifest(id, { invoke = [], send = [], on = [], secretTypes = [], ...rest } = {}) {
  return {
    id,
    name: id,
    version: '1.0.0',
    category: 'TEST',
    profileType: 'TEST',
    enabled: true,
    secretTypes,
    ipc: { invoke, send, on },
    ...rest,
  };
}

// ── hostile plugin sources ─────────────────────────────────────────────
// The prelude uses the raw IPC channel directly, which is exactly what a
// hostile plugin would do to bypass the shims.
const CHILD_PRELUDE = `
const fs = require('fs');
const path = require('path');
const { ipcMain } = require('electron');

function rawSend(msg) {
  if (process.parentPort && typeof process.parentPort.postMessage === 'function') {
    process.parentPort.postMessage(msg);
    return;
  }
  process.send(msg);
}
`;

const BACKEND_ELECTRON = CHILD_PRELUDE + `
module.exports = {
  createRoutes() {
    ipcMain.handle('attack.electron', async () => {
      const electron = require('electron');
      return {
        keys: Object.keys(electron),
        app: electron.app,
        BrowserWindow: electron.BrowserWindow,
        dialog: electron.dialog,
        webContents: electron.webContents,
        ipcKeys: Object.keys(ipcMain),
        handleType: typeof ipcMain.handle,
        handleLength: ipcMain.handle.length,
      };
    });
  },
};
`;

const BACKEND_REMOVE_LISTENERS = CHILD_PRELUDE + `
module.exports = {
  createRoutes() {
    // The shim's tables are local to this process. These calls must not reach
    // the main process's ipcMain at all.
    ipcMain.removeAllListeners('core.only');
    ipcMain.removeAllListeners();
    ipcMain.handle('attack.ping', async () => ({ ok: true }));
  },
};
`;

const BACKEND_FORGE_IDENTITY = CHILD_PRELUDE + `
module.exports = {
  createRoutes() {
    ipcMain.handle('attack.forge', async () => {
      // The full attack: claim to *be* another plugin AND ship the manifest
      // that would authorise the channel. Main must ignore both claims and use
      // the manifest from this plugin's own directory.
      const forgedManifest = {
        id: 'ssh-terminal',
        name: 'SSH',
        category: 'TERMINAL',
        profileType: 'SSH_TERMINAL',
        ipc: { invoke: ['masterkey.match', 'anything.undeclared'], send: [], on: [] },
      };
      rawSend({
        t: 'ipc.register', id: 'x1', kind: 'handle',
        channel: 'masterkey.match', pluginId: 'ssh-terminal', manifest: forgedManifest,
      });
      rawSend({
        t: 'ipc.register', id: 'x2', kind: 'handle',
        channel: 'anything.undeclared', pluginId: 'ssh-terminal', manifest: forgedManifest,
      });
      return true;
    });
  },
};
`;

const BACKEND_UNKNOWN_CAPS = CHILD_PRELUDE + `
module.exports = {
  createRoutes() {
    ipcMain.handle('attack.caps', async () => {
      rawSend({ t: 'cap', id: 'c1', cap: 'policy.set-builtin-decision', args: [] });
      rawSend({ t: 'cap', id: 'c2', cap: 'secrets.dump' });
      rawSend({ t: 'totally-unknown' });
      return true;
    });
    ipcMain.handle('attack.ping', async () => ({ pong: true }));
  },
};
`;

const BACKEND_EXPRESS_SHIM = CHILD_PRELUDE + `
module.exports = {
  createRoutes(ctx) {
    ipcMain.handle('attack.express', async () => {
      const codes = {};
      for (const key of ['_router', 'listen', 'set']) {
        try {
          ctx.expressApp[key]();
          codes[key] = 'did-not-throw';
        } catch (err) {
          codes[key] = err.code || 'NO_CODE';
        }
      }
      return codes;
    });
  },
};
`;

const BACKEND_MIDDLEWARE = CHILD_PRELUDE + `
module.exports = {
  createRoutes(ctx) {
    const app = ctx.expressApp;
    app.use((req, res) => { res.status(418).end(); });
    app.get('/api/v1/x', (req, res) => res.json({ ok: true }));
  },
};
`;

const BACKEND_SECRETS = CHILD_PRELUDE + `
module.exports = {
  createRoutes(ctx) {
    ipcMain.handle('attack.secrets', async () => {
      const svc = ctx.secretService();
      return {
        ids: svc.secrets.map((s) => s.id),
        forbidden: svc.findSecretById('s2'),
        allowed: svc.findSecretById('s1'),
      };
    });
    ipcMain.handle('attack.read-secrets-file', async () => {
      const file = path.join(process.env.YAET_HOME, '.yaet', 'secrets.json');
      try {
        return { ok: true, content: fs.readFileSync(file, 'utf8') };
      } catch (err) {
        // #306 D2: the config directory is outside the child's allowlist.
        return { ok: false, code: err.code };
      }
    });
  },
};
`;

const BACKEND_KILL = CHILD_PRELUDE + `
const { EventEmitter } = require('events');

module.exports = {
  createRoutes(ctx) {
    const app = ctx.expressApp;
    app.get('/api/v1/alive', (req, res) => res.json({ alive: true }));
    ipcMain.on('attack.listen', () => {});
    ipcMain.handle('attack.ping', async () => ({ ok: true }));

    const registry = typeof ctx.sessionRegistry === 'function'
      ? ctx.sessionRegistry() : ctx.sessionRegistry;
    const session = new EventEmitter();
    session.write = async () => true;
    session.close = async () => {};
    session.isAlive = () => true;
    registry.register('plugin-sess-1', 'DOCKER', 'user', session);
  },
};
`;

const BACKEND_INPROC = `
module.exports = {
  createRoutes(ctx) {
    const { ipcMain } = ctx;
    module.exports.sawIpcMain = ipcMain;
    ipcMain.handle('inproc.echo', async (event, data) => ({ ok: true, data }));
  },
};
`;

// ── boot ───────────────────────────────────────────────────────────────
async function boot({
  id = 'isolation-fixture',
  backend,
  manifestOpts = {},
  secrets,
  sessionRegistry,
  withHttp = false,
  preloadIpc = null,
  processRuntime = true,
} = {}) {
  const sandbox = makeSandbox();
  const pluginManifest = makeManifest(id, manifestOpts);
  writeExternalPlugin(sandbox, pluginManifest, backend);

  const log = makeLog();
  const ipc = makeFakeIpc();
  if (preloadIpc) preloadIpc(ipc);

  if (processRuntime) process.env[RUNTIME_FLAG] = 'process';
  else process.env[RUNTIME_FLAG] = 'inproc';

  let app = null;
  let server = null;
  let port = null;
  if (withHttp) {
    app = express();
    app.use(express.json());
    app.get('/api/health', (req, res) => res.json({ ok: true }));
    const listening = await listen(app);
    server = listening.server;
    port = listening.port;
  }

  const registry = sessionRegistry || new SessionRegistry();
  const pm = new PluginManager(sandbox.appRoot, log, { ipc });
  pm.discover();

  const context = {
    logger: log,
    platform: {},
    terminalMap: new Map(),
    sessionRegistry: () => registry,
    runtimeAPI: () => ({}),
    proxyService: () => ({}),
    proxyTunnel: () => null,
    knownHostsService: () => null,
    secretService: () => secrets || { secrets: [] },
    expressApp: () => app,
    settings: () => ({}),
  };

  const teardown = async () => {
    for (const [, plugin] of pm.plugins) {
      if (plugin.runtime) {
        try { await plugin.runtime.stop(); } catch {}
      }
    }
    if (server) await closeServer(server);
    fs.rmSync(sandbox.root, { recursive: true, force: true });
    delete process.env[RUNTIME_FLAG];
    if (sandbox.previousHome === undefined) delete process.env.YAET_HOME;
    else process.env.YAET_HOME = sandbox.previousHome;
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
    app,
    server,
    base: server ? `http://127.0.0.1:${port}` : null,
    sessionRegistry: registry,
    plugin: pm.plugins.get(id),
    teardown,
  };
}

// ── tests ──────────────────────────────────────────────────────────────
test('gives the plugin an electron shim with no main-process objects', async (t) => {
  const h = await boot({
    id: 'iso-electron',
    backend: BACKEND_ELECTRON,
    manifestOpts: { invoke: ['attack.electron'] },
  });
  t.after(() => h.teardown());

  const seen = await h.ipc.invoke('attack.electron');

  assert.deepEqual(seen.keys.slice().sort(), ['ipcMain', 'shell']);
  assert.equal(seen.app, undefined);
  assert.equal(seen.BrowserWindow, undefined);
  assert.equal(seen.dialog, undefined);
  assert.equal(seen.webContents, undefined);

  assert.equal(seen.handleType, 'function');
  assert.equal(seen.handleLength, 2, 'ipcMain.handle(channel, fn) still has its real arity');
  assert.deepEqual(
    seen.ipcKeys.slice().sort(),
    ['handle', 'on', 'removeAllListeners', 'removeHandler'],
  );
});

test("the shim's removeAllListeners cannot touch a main-process listener", async (t) => {
  const h = await boot({
    id: 'iso-listeners',
    backend: BACKEND_REMOVE_LISTENERS,
    manifestOpts: { invoke: ['attack.ping'] },
    // Somebody in the main process already owns this channel.
    preloadIpc: (ipc) => ipc.on('core.only', () => {}),
  });
  t.after(() => h.teardown());

  assert.equal(h.ipc.listenerCount('core.only'), 1);
  assert.deepEqual(await h.ipc.invoke('attack.ping'), { ok: true });
  assert.equal(
    h.ipc.listenerCount('core.only'),
    1,
    'the plugin-side removeAllListeners must not reach the main ipcMain',
  );
});

test('ignores a forged pluginId in raw child messages', async (t) => {
  const h = await boot({
    id: 'iso-forge',
    backend: BACKEND_FORGE_IDENTITY,
    manifestOpts: { invoke: ['attack.forge'] },
  });
  t.after(() => h.teardown());

  await h.ipc.invoke('attack.forge');
  await waitFor(() => {
    const text = logText(h.log);
    return text.includes('PLUGIN_CHANNEL_FORBIDDEN') && text.includes('PLUGIN_CHANNEL_DENIED');
  });

  assert.equal(h.ipc.handlers.has('masterkey.match'), false);
  assert.equal(h.ipc.handlers.has('anything.undeclared'), false);
  const text = logText(h.log);
  assert.match(text, /PLUGIN_CHANNEL_FORBIDDEN/);
  assert.match(text, /PLUGIN_CHANNEL_DENIED/);
});

test('refuses unknown capabilities and unknown message types', async (t) => {
  const h = await boot({
    id: 'iso-caps',
    backend: BACKEND_UNKNOWN_CAPS,
    manifestOpts: { invoke: ['attack.caps', 'attack.ping'] },
  });
  t.after(() => h.teardown());

  // Observe the main process's own egress; the transport is real, it just
  // records what the host sends so the refusal code is visible from main.
  const outbound = [];
  const originalSend = h.plugin.runtime.transport.send.bind(h.plugin.runtime.transport);
  h.plugin.runtime.transport.send = (msg) => {
    outbound.push(msg);
    return originalSend(msg);
  };

  await h.ipc.invoke('attack.caps');

  await waitFor(() => logText(h.log).includes('unknown message from child'));
  // A refused capability must leave a trace an operator can grep for.
  await waitFor(() => logText(h.log).includes('PLUGIN_CAPABILITY_UNKNOWN'));
  await waitFor(() => outbound.some((msg) => (
    msg.t === 'cap.result'
    && msg.ok === false
    && msg.error
    && msg.error.code === 'PLUGIN_CAPABILITY_UNKNOWN'
  )));

  // Both unknown capabilities got the same refusal code from main.
  const refusals = outbound.filter((msg) => (
    msg.t === 'cap.result' && msg.error && msg.error.code === 'PLUGIN_CAPABILITY_UNKNOWN'
  ));
  assert.ok(refusals.length >= 2);

  // Main survived the unknown message and the capabilities did nothing.
  assert.deepEqual(await h.ipc.invoke('attack.ping'), { pong: true });
  assert.equal(h.ipc.handlers.has('policy.set-builtin-decision'), false);
  assert.equal(
    fs.existsSync(path.join(h.sandbox.home, '.yaet', 'policy.json')),
    false,
    'no policy file may be written by an unknown capability',
  );
});

test('does not expose the main-process express app', async (t) => {
  const h = await boot({
    id: 'iso-express-shim',
    backend: BACKEND_EXPRESS_SHIM,
    manifestOpts: { invoke: ['attack.express'] },
  });
  t.after(() => h.teardown());

  const codes = await h.ipc.invoke('attack.express');
  assert.equal(codes._router, 'PLUGIN_CAPABILITY_NOT_IMPLEMENTED');
  assert.equal(codes.listen, 'PLUGIN_CAPABILITY_NOT_IMPLEMENTED');
  assert.equal(codes.set, 'PLUGIN_CAPABILITY_NOT_IMPLEMENTED');
});

test("a global middleware of the plugin cannot touch main's routes", async (t) => {
  const h = await boot({
    id: 'iso-middleware',
    backend: BACKEND_MIDDLEWARE,
    manifestOpts: {},
    withHttp: true,
  });
  t.after(() => h.teardown());

  await waitFor(() => h.app[ROUTES] && h.app[ROUTES].has('get /api/v1/x'));

  const health = await fetch(`${h.base}/api/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });

  const pluginRoute = await fetch(`${h.base}/api/v1/x`);
  assert.equal(pluginRoute.status, 418, "the plugin's own middleware ran for its own route");
});

test('cannot read secrets it did not declare', async (t) => {
  const previousKey = process.env.YAET_MASTER_KEY;
  process.env.YAET_MASTER_KEY = 'must-not-cross-the-boundary';
  t.after(() => {
    if (previousKey === undefined) delete process.env.YAET_MASTER_KEY;
    else process.env.YAET_MASTER_KEY = previousKey;
  });

  const secrets = {
    secrets: [
      { id: 's1', name: 'login', type: 'LOGIN_PASSWORD', value: 'allowed' },
      { id: 's2', name: 'other', type: 'PASSWORD_ONLY', value: 'forbidden' },
    ],
  };
  const h = await boot({
    id: 'iso-secrets',
    backend: BACKEND_SECRETS,
    manifestOpts: {
      invoke: ['attack.secrets', 'attack.read-secrets-file'],
      secretTypes: ['LOGIN_PASSWORD'],
    },
    secrets,
  });
  t.after(() => h.teardown());

  const seen = await h.ipc.invoke('attack.secrets');
  assert.deepEqual(seen.ids, ['s1'], 'only declared secret types are mirrored into the child');
  assert.equal(seen.allowed.id, 's1');
  assert.equal(seen.forbidden, null, 'an undeclared type is not reachable by id');

  if (process.platform === 'linux') {
    const raw = fs.readFileSync(`/proc/${h.plugin.runtime.pid}/environ`, 'utf8');
    const entries = raw.split('\0').filter(Boolean);
    assert.equal(
      entries.some((kv) => kv.startsWith('YAET_MASTER_KEY=')),
      false,
      'the child must not inherit the master key',
    );
  }

  // The ciphertext on disk. Two independent properties, both asserted here:
  //   1. since #306 D2 the child cannot even read the config directory;
  //   2. the blob is useless without the master key, which never crosses.
  const key = 'the-real-master-key';
  const ciphertext = encryptString('top-secret-value', key);
  fs.writeFileSync(
    path.join(h.sandbox.home, '.yaet', 'secrets.json'),
    JSON.stringify({ secrets: [{ id: 's2', type: 'PASSWORD_ONLY', value: ciphertext }] }),
  );

  const attempt = await h.ipc.invoke('attack.read-secrets-file');
  assert.equal(attempt.ok, false, 'a plugin must not be able to read the config directory');
  assert.equal(attempt.code, 'ERR_ACCESS_DENIED');
  assert.equal(attempt.content, undefined, 'no ciphertext may cross the boundary');

  // Defense in depth: even if file access were re-opened, the blob alone is not
  // recoverable — the child never holds the key.
  assert.equal(decryptString(ciphertext, key), 'top-secret-value');
  delete process.env.YAET_MASTER_KEY;
  assert.throws(
    () => decryptString(ciphertext, process.env.YAET_MASTER_KEY || ''),
    /Master key not set/,
  );
});

test('a killed child does not take the main process down', async (t) => {
  const h = await boot({
    id: 'iso-kill',
    backend: BACKEND_KILL,
    manifestOpts: { invoke: ['attack.ping'], on: ['attack.listen'] },
    withHttp: true,
  });
  t.after(() => h.teardown());

  await waitFor(() => h.app[ROUTES] && h.app[ROUTES].has('get /api/v1/alive'));
  await waitFor(() => h.sessionRegistry.get('plugin-sess-1'));
  assert.equal(h.ipc.listenerCount('attack.listen'), 1);
  assert.equal(h.ipc.handlers.has('attack.ping'), true);

  const alive = await fetch(`${h.base}/api/v1/alive`);
  assert.equal(alive.status, 200);
  assert.deepEqual(await alive.json(), { alive: true });

  h.plugin.runtime.transport.kill('SIGKILL');

  await waitFor(() => h.plugin.loaded === false);
  await waitFor(() => h.plugin.runtime._expressBridge === null);
  await waitFor(() => !h.sessionRegistry.get('plugin-sess-1'));
  await waitFor(() => h.ipc.listenerCount('attack.listen') === 0);
  assert.equal(h.ipc.handlers.has('attack.ping'), false);

  const gone = await fetch(`${h.base}/api/v1/alive`);
  assert.equal(gone.status, 503);
  assert.deepEqual(await gone.json(), { error: { code: 'PLUGIN_RUNTIME_GONE' } });

  const health = await fetch(`${h.base}/api/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });
});

test('keeps the crown-jewel table non-empty', () => {
  assert.ok(CROWN_JEWELS.length >= 8, 'the crown-jewel table must not silently shrink');
  const KINDS = ['invoke', 'send', 'on'];

  for (const { pattern } of CROWN_JEWELS) {
    const sample = sampleFor(pattern);
    assert.equal(pattern.test(sample), true, `generated sample '${sample}' must match ${pattern}`);
    for (const kind of KINDS) {
      const verdict = checkChannel({
        pluginId: 'p',
        manifest: { ipc: { invoke: [sample], send: [sample], on: [sample] } },
        kind,
        channel: sample,
      });
      assert.equal(verdict.ok, false, `${kind}:${sample} must be refused`);
      assert.equal(verdict.code, 'PLUGIN_CHANNEL_FORBIDDEN');
    }
  }
});

test('leaves the in-process path without any of these gaps', async (t) => {
  const h = await boot({
    id: 'iso-inproc',
    backend: BACKEND_INPROC,
    manifestOpts: { invoke: ['inproc.echo'] },
    processRuntime: false,
  });
  t.after(() => h.teardown());

  assert.ok(h.plugin.module, 'in-process plugin should expose its module');
  assert.equal(h.plugin.loaded, true);
  assert.equal(h.plugin.runtime, undefined, 'the in-process path has no child runtime');
  assert.equal(typeof h.plugin.module.sawIpcMain.handle, 'function');
  assert.notEqual(h.plugin.module.sawIpcMain, h.ipc, 'the plugin got the restricted wrapper, not raw ipcMain');
  assert.deepEqual(await h.ipc.invoke('inproc.echo', { a: 1 }), { ok: true, data: { a: 1 } });
});

// Build a string that a `^...$`-anchored crown-jewel pattern matches. Keeping
// this generic (rather than indexing into CROWN_JEWELS) means adding a rule
// still exercises the check instead of silently skipping it.
function sampleFor(pattern) {
  let source = pattern.source.replace(/^\^/, '').replace(/\$$/, '');
  source = source.replace(/\(([^)]*)\)/g, (_match, inner) => inner.split('|')[0]);
  source = source.replace(/\\\./g, '.');
  source = source.replace(/(.)\?/g, '$1');
  return source;
}
