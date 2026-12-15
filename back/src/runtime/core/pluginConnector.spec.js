/**
 * #306 D1-d — connector factory proxying for out-of-process plugin backends.
 *
 * In the in-process path (tests only; bundled plugins in production) an external
 * plugin's `runtimeAPI.registerConnector()` writes
 * straight into the shared connector registry, which is how the built-in AI and
 * the session tools reach S3/WebDAV style connectors. With the plugin child
 * owning the factory, main has to register a proxy instead.
 *
 * These tests use the real `runtime/connectors/registry` (reset around every
 * case) and a real forked child; only the main-side host objects are faked.
 */
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const net = require('node:net');

const registry = require('../connectors/registry');
const { PluginManager } = require('./pluginHost');
const { resetConnectorOwners } = require('./pluginRuntime/connectorBridge');
const { ProxyService } = require('../services/proxyService');

// ── fixtures ───────────────────────────────────────────────────────────
function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-connector-'));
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

function logText(log) {
  return log.calls.map(([, ...parts]) => parts.join(' ')).join('\n');
}

function makeFakeIpc() {
  const handlers = new Map();
  return {
    handlers,
    handle(channel, fn) { handlers.set(channel, fn); },
    on() {},
    removeHandler(channel) { handlers.delete(channel); },
    removeAllListeners() {},
    listenerCount() { return 0; },
    invoke(channel, data, sender = { id: 1 }) {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`no handler for '${channel}'`);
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

const CHILD_PRELUDE = `
const { ipcMain } = require('electron');
const rawSend = (msg) => {
  if (process.parentPort && typeof process.parentPort.postMessage === 'function') process.parentPort.postMessage(msg);
  else process.send(msg);
};
`;

const BACKEND = `${CHILD_PRELUDE}
class FakeExplorer {
  constructor(log, config) { this.log = log; this.config = config || null; }
  async listFiles(p) { return [{ name: p, type: 'file' }]; }
  async readFile(p) { return Buffer.from('bytes:' + p); }
  async boom() { throw Object.assign(new Error('nope'), { code: 'EXPLODED' }); }
  async hostKeyBoom() {
    throw Object.assign(new Error('Unknown SSH host key'), {
      code: 'HOST_KEY_UNKNOWN',
      details: { status: 'UNKNOWN', leg: 'target', host: '10.0.0.9', port: 2222, keyType: 'ssh-ed25519', sha256: 'SHA256:abc', md5: 'aa:bb' },
      cause: Object.assign(new Error('handshake failed'), { code: 'ERR_HANDSHAKE' }),
    });
  }
  async capabilityBoom() {
    throw Object.assign(new Error('Plugin capability "proxyTunnel" is not available'), {
      code: 'PLUGIN_CAPABILITY_NOT_IMPLEMENTED',
      details: { capability: 'proxyTunnel' },
    });
  }
  async configValue() { return this.config; }
}

module.exports = {
  createRoutes(ctx) {
    ctx.runtimeAPI.registerConnector('S3_FILE_EXPLORER', (log, config) => new FakeExplorer(log, config));
    ipcMain.handle('t.ping', async () => 'pong');
  },
};
`;

// No electron import: the in-process path really resolves `require('electron')`
// from the plugin's own directory, which a temp sandbox cannot.
const BACKEND_INPROC = `
class FakeExplorer {
  constructor(log, config) { this.log = log; this.config = config || null; }
  async listFiles(p) { return [{ name: p, type: 'file' }]; }
}

module.exports = {
  createRoutes(ctx) {
    ctx.runtimeAPI.registerConnector('S3_FILE_EXPLORER', (log, config) => new FakeExplorer(log, config));
  },
};
`;

function makeManifest(id = 'connector-fixture', over = {}) {
  return {
    id,
    name: 'Connector Fixture',
    version: '1.0.0',
    category: 'FILE_EXPLORER',
    profileType: 'S3_FILE_EXPLORER',
    enabled: true,
    ipc: { invoke: ['t.ping'], send: [], on: [] },
    ...over,
  };
}

async function boot({ id = 'connector-fixture', backend = BACKEND, manifestOver = {}, processRuntime = true, contextOver = {} } = {}) {
  const sandbox = makeSandbox();
  const pluginManifest = makeManifest(id, manifestOver);
  writeExternalPlugin(sandbox, pluginManifest, backend);

  const log = makeLog();
  const ipc = makeFakeIpc();

  const pm = new PluginManager(sandbox.appRoot, log, { ipc, processRuntime });
  pm.discover();

  const context = {
    logger: log,
    platform: {},
    terminalMap: new Map(),
    sessionRegistry: () => null,
    // inproc hands the plugin a restricted wrapper over this object
    runtimeAPI: () => ({ registerConnector: (type, factory) => registry.registerConnector(type, factory) }),
    proxyService: () => ({}),
    proxyTunnel: () => null,
    knownHostsService: () => null,
    secretService: () => ({ secrets: [] }),
    expressApp: () => ({}),
    settings: () => ({}),
    ...contextOver,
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
    // #317: loadAll prepares only. Start the backend for the tests that
    // exercise what the child registers.
    if (processRuntime) await pm._ensureStarted(id);
  } catch (err) {
    await teardown();
    throw err;
  }

  return {
    sandbox,
    pm,
    log,
    ipc,
    plugin: pm.plugins.get(id),
    teardown,
  };
}

beforeEach(() => {
  registry.resetConnectors();
  resetConnectorOwners();
});

afterEach(() => {
  registry.resetConnectors();
  resetConnectorOwners();
});

// ── tests ──────────────────────────────────────────────────────────────
test('registers the declared connector type in the main registry', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());

  await waitFor(() => registry.hasConnector('S3_FILE_EXPLORER'));
  assert.deepEqual(registry.listConnectors(), ['S3_FILE_EXPLORER']);
  assert.equal(h.plugin.loaded, true);
});

test('creates the session in the child and calls its methods', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());
  await waitFor(() => registry.hasConnector('S3_FILE_EXPLORER'));

  const session = registry.createConnector('S3_FILE_EXPLORER', h.log, { bucket: 'b1' });
  assert.deepEqual(await session.listFiles('/top'), [{ name: '/top', type: 'file' }]);
  assert.deepEqual(await session.configValue(), { bucket: 'b1' });
});

test('round-trips a Buffer result', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());
  await waitFor(() => registry.hasConnector('S3_FILE_EXPLORER'));

  const session = registry.createConnector('S3_FILE_EXPLORER', h.log, {});
  const data = await session.readFile('/f.txt');
  assert.equal(Buffer.isBuffer(data), true, 'the proxy must give back a Buffer, not a plain object');
  assert.equal(data.toString(), 'bytes:/f.txt');
});

test('propagates a child error with its code', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());
  await waitFor(() => registry.hasConnector('S3_FILE_EXPLORER'));

  const session = registry.createConnector('S3_FILE_EXPLORER', h.log, {});
  await assert.rejects(
    () => session.boom(),
    (err) => err.message === 'nope' && err.code === 'EXPLODED',
  );
});

test('propagates err.details and err.cause across the real child boundary (#337)', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());
  await waitFor(() => registry.hasConnector('S3_FILE_EXPLORER'));

  const session = registry.createConnector('S3_FILE_EXPLORER', h.log, {});
  await assert.rejects(
    () => session.hostKeyBoom(),
    (err) => {
      assert.equal(err.message, 'Unknown SSH host key');
      assert.equal(err.code, 'HOST_KEY_UNKNOWN');
      assert.deepEqual(err.details, {
        status: 'UNKNOWN', leg: 'target', host: '10.0.0.9', port: 2222,
        keyType: 'ssh-ed25519', sha256: 'SHA256:abc', md5: 'aa:bb',
      });
      assert.ok(err.cause instanceof Error, 'cause must be rebuilt as an Error');
      assert.equal(err.cause.message, 'handshake failed');
      assert.equal(err.cause.code, 'ERR_HANDSHAKE');
      return true;
    },
  );
});

test('propagates PLUGIN_CAPABILITY_NOT_IMPLEMENTED as a coded rejection, not a crash (#339)', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());
  await waitFor(() => registry.hasConnector('S3_FILE_EXPLORER'));

  const session = registry.createConnector('S3_FILE_EXPLORER', h.log, {});
  await assert.rejects(
    () => session.capabilityBoom(),
    (err) => err.code === 'PLUGIN_CAPABILITY_NOT_IMPLEMENTED'
      && err.details && err.details.capability === 'proxyTunnel',
  );
  // The host survived the coded error: a following call still works.
  assert.deepEqual(await session.listFiles('/alive'), [{ name: '/alive', type: 'file' }]);
});

// ── #338: connector session events over the real child ──────────────────
const TERMINAL_BACKEND = `${CHILD_PRELUDE}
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
      this.emit('output', { data: 'bye\\r\\n' });
      this.emit('shellClose', { exitCode: 7 });
      return true;
    }
    this.emit('output', { data: 'echo:' + line + '\\r\\n' });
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
    ctx.runtimeAPI.registerConnector('S3_FILE_EXPLORER', (log, config) => new FakeTerm(log, config));
  },
};
`;

function nextEvent(emitter, name, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for '${name}'`)), timeoutMs);
    emitter.once(name, (payload) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

test('re-emits child session events (output/shellClose) on the remote connector (#338)', async (t) => {
  const h = await boot({ id: 'connector-terminal', backend: TERMINAL_BACKEND });
  t.after(() => h.teardown());
  await waitFor(() => registry.hasConnector('S3_FILE_EXPLORER'));

  const session = registry.createConnector('S3_FILE_EXPLORER', h.log, {});
  assert.equal(typeof session.on, 'function', 'the remote connector must expose .on (#338)');

  const firstOutput = nextEvent(session, 'output');
  await session.connect({});
  assert.deepEqual(await firstOutput, { data: 'ready$ ' });

  const echo = nextEvent(session, 'output');
  assert.equal(await session.write('hello\n'), true);
  assert.deepEqual(await echo, { data: 'echo:hello' + String.fromCharCode(13, 10) });

  const closed = nextEvent(session, 'shellClose');
  assert.equal(await session.write('exit\n'), true);
  // shellClose payload rides the fixed wire shape {exitCode, signal} via eventPayload
  const payload = await closed;
  assert.equal(payload.exitCode, 7);
});

// ── #339-B: proxyTunnel through a real ProxyService + CONNECT proxy ─────
const TUNNEL_BACKEND = `${CHILD_PRELUDE}
class TunnelExplorer {
  constructor(log, config, proxyTunnel) { this.log = log; this.config = config || null; this._proxyTunnel = proxyTunnel; }
  _svc() {
    const injected = this._proxyTunnel;
    return typeof injected === 'function' ? injected(this.log) : injected;
  }
  async tunnelEcho(proxy, host, port) {
    const svc = this._svc();
    const sock = await svc.createProxyConnection(proxy, host, port, () => ({ secrets: [] }));
    try {
      const received = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('echo timed out')), 5000);
        sock.once('data', (chunk) => { clearTimeout(timer); resolve(String(chunk)); });
        sock.once('error', (err) => { clearTimeout(timer); reject(err); });
      });
      sock.write('ping');
      return await received;
    } finally {
      try { sock.end(); } catch {}
    }
  }
}
module.exports = {
  createRoutes(ctx) {
    const proxyTunnel = ctx.proxyTunnel;
    ctx.runtimeAPI.registerConnector('S3_FILE_EXPLORER', (log, config) => new TunnelExplorer(log, config, proxyTunnel));
  },
};
`;

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server.address().port;
}

function startEchoServer() {
  const server = net.createServer((sock) => sock.pipe(sock));
  return listen(server).then((port) => ({ server, port }));
}

function startConnectProxy() {
  const server = net.createServer((client) => {
    let head = '';
    const onData = (chunk) => {
      head += chunk.toString('latin1');
      if (!head.includes(String.fromCharCode(13, 10, 13, 10))) return;
      client.removeListener('data', onData);
      const match = head.match(/^CONNECT ([^:\s]+):(\d+) /);
      if (!match) { client.destroy(); return; }
      const upstream = net.connect(Number(match[2]), match[1], () => {
        client.write('HTTP/1.1 200 Connection Established' + String.fromCharCode(13, 10, 13, 10));
        client.pipe(upstream);
        upstream.pipe(client);
      });
      upstream.on('error', () => client.destroy());
      client.on('error', () => upstream.destroy());
    };
    client.on('data', onData);
  });
  return listen(server).then((port) => ({ server, port }));
}

test('opens a real proxy tunnel through main ProxyService to a child socket (#339-B)', async (t) => {
  const echo = await startEchoServer();
  const proxy = await startConnectProxy();
  t.after(async () => {
    echo.server.close();
    proxy.server.close();
  });

  const h = await boot({
    id: 'connector-tunnel',
    backend: TUNNEL_BACKEND,
    contextOver: {
      // The composition-root shape: a (log) => ProxyService factory.
      proxyTunnel: (log) => new ProxyService(log),
    },
  });
  t.after(() => h.teardown());
  await waitFor(() => registry.hasConnector('S3_FILE_EXPLORER'));

  const session = registry.createConnector('S3_FILE_EXPLORER', h.log, {});
  const echoed = await session.tunnelEcho(
    { type: 'HTTP', host: '127.0.0.1', port: proxy.port },
    '127.0.0.1',
    echo.port,
  );
  assert.equal(echoed, 'ping');
});

test('fails a proxied connect with a clean PLUGIN_CAPABILITY_NOT_IMPLEMENTED when the host has no ProxyService (#339-B fallback)', async (t) => {
  const h = await boot({ id: 'connector-tunnel-off', backend: TUNNEL_BACKEND });
  t.after(() => h.teardown());
  await waitFor(() => registry.hasConnector('S3_FILE_EXPLORER'));

  const session = registry.createConnector('S3_FILE_EXPLORER', h.log, {});
  await assert.rejects(
    () => session.tunnelEcho({ type: 'HTTP', host: '127.0.0.1', port: 1 }, '127.0.0.1', 22),
    (err) => err.code === 'PLUGIN_CAPABILITY_NOT_IMPLEMENTED',
  );
});

test('refuses a connector type that is not the manifest profileType', async (t) => {
  const h = await boot({
    id: 'connector-mismatch',
    backend: `${CHILD_PRELUDE}
module.exports = {
  createRoutes() {
    rawSend({ t: 'connector.register', type: 'SOMEONE_ELSES_TYPE' });
  },
};
`,
  });
  t.after(() => h.teardown());

  await waitFor(() => logText(h.log).includes('CONNECTOR_TYPE_MISMATCH'));
  assert.equal(registry.hasConnector('SOMEONE_ELSES_TYPE'), false);
  // The declared type keeps its lazy proxy, but the child never registered a
  // real connector behind it: first use must fail, not silently resolve.
  await assert.rejects(
    () => registry.createConnector('S3_FILE_EXPLORER', h.log, {}).listFiles('/x'),
    /No connector registered for S3_FILE_EXPLORER/,
  );
});

test('refuses a type another owner already registered', async (t) => {
  const original = { listFiles: async () => ['original'] };
  registry.registerConnector('S3_FILE_EXPLORER', () => original);

  const h = await boot();
  t.after(() => h.teardown());

  await waitFor(() => logText(h.log).includes('CONNECTOR_TAKEN'));
  // The pre-existing registration still wins: nobody's session construction
  // may be hijacked by a plugin that happens to register the same type.
  assert.equal(registry.createConnector('S3_FILE_EXPLORER', h.log, {}), original);
});

test('fails every call after the child died', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());
  await waitFor(() => registry.hasConnector('S3_FILE_EXPLORER'));

  const session = registry.createConnector('S3_FILE_EXPLORER', h.log, {});
  assert.deepEqual(await session.listFiles('/before'), [{ name: '/before', type: 'file' }]);

  h.plugin.runtime.transport.kill('SIGKILL');
  await waitFor(() => h.plugin.loaded === false);
  await waitFor(() => h.plugin.runtime._connectorBridge === null);

  await assert.rejects(
    () => session.listFiles('/after'),
    (err) => err.code === 'PLUGIN_RUNTIME_GONE',
  );
  const fresh = registry.createConnector('S3_FILE_EXPLORER', h.log, {});
  await assert.rejects(
    () => fresh.listFiles('/after'),
    (err) => err.code === 'PLUGIN_RUNTIME_GONE',
  );
});

test('does not expose non-function properties of the session', async (t) => {
  const h = await boot();
  t.after(() => h.teardown());
  await waitFor(() => registry.hasConnector('S3_FILE_EXPLORER'));

  const session = registry.createConnector('S3_FILE_EXPLORER', h.log, { bucket: 'b' });
  assert.equal(session.then, undefined, 'the proxy must not be thenable');
  assert.equal(typeof session.listFiles, 'function');
  // An unknown method is a refusal from the child, never a silent undefined.
  await assert.rejects(
    () => session.notARealMethod(),
    (err) => err.code === 'CONNECTOR_METHOD_MISSING',
  );
});

test('refuses a type a different plugin already claimed', async (t) => {
  // Two plugins that both declare S3_FILE_EXPLORER: the second must not be able
  // to take over the type, or its sessions would be built by the wrong plugin.
  const first = await boot({ id: 'connector-first' });
  t.after(() => first.teardown());
  await waitFor(() => registry.hasConnector('S3_FILE_EXPLORER'));

  const second = await boot({ id: 'connector-second' });
  t.after(() => second.teardown());

  await waitFor(() => logText(second.log).includes('CONNECTOR_TAKEN'));
  const session = registry.createConnector('S3_FILE_EXPLORER', second.log, {});
  assert.deepEqual(await session.listFiles('/who'), [{ name: '/who', type: 'file' }]);
  // Still answering from the first plugin's child: its call is the one that
  // would have failed if the second plugin had overwritten the registration.
  await first.teardown();
  await assert.rejects(
    () => session.listFiles('/dead'),
    (err) => err.code === 'PLUGIN_RUNTIME_GONE',
  );
});

test('leaves the in-process path untouched when the flag is off', async (t) => {
  const h = await boot({ id: 'connector-inproc', backend: BACKEND_INPROC, processRuntime: false });
  t.after(() => h.teardown());

  assert.ok(h.plugin.module, 'in-process plugin should expose its module');
  assert.equal(h.plugin.runtime, undefined);
  await waitFor(() => registry.hasConnector('S3_FILE_EXPLORER'));

  const session = registry.createConnector('S3_FILE_EXPLORER', h.log, { bucket: 'inproc' });
  assert.deepEqual(await session.listFiles('/x'), [{ name: '/x', type: 'file' }]);
  assert.equal(session.constructor.name, 'FakeExplorer', 'inproc hands out the real session object');
});