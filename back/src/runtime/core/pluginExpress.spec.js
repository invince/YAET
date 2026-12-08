/**
 * #306 D1-b — express route proxying for out-of-process plugin backends.
 *
 * These tests use a real `express()` app with a real `listen(0)` and Node's
 * built-in `fetch`, plus a real forked child process. Nothing in the transport
 * layer is mocked; only the test fixture's IPC host is faked (as in
 * pluginRuntime.spec.js).
 */
const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const express = require('express');
const { PluginManager } = require('./pluginHost');
const {
  ExpressBridge,
  clearLazyPrefixes,
  getRegistry,
  installLazyPrefixMiddleware,
  registerLazyPrefix,
} = require('./pluginRuntime/expressBridge');

const REPO = path.join(__dirname, '..', '..', '..', '..');

// #320: the lazy prefix table is module-level so the adapter can install the
// middleware before any manager exists. Each test starts from a clean table.
afterEach(() => clearLazyPrefixes());

// ── fixtures ───────────────────────────────────────────────────────────
function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-express-'));
  const home = path.join(root, 'home');
  const appRoot = path.join(root, 'app', 'back');
  const bundledDir = path.join(root, 'app', 'plugins');
  const externalDir = path.join(home, '.yaet', 'plugins');
  fs.mkdirSync(appRoot, { recursive: true });
  fs.mkdirSync(bundledDir, { recursive: true });
  fs.mkdirSync(externalDir, { recursive: true });
  // The child resolves `ctx.projectRequire('multer')` from <app>/noop.js, so
  // point the sandbox app root at the repo's node_modules without copying it.
  fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(root, 'app', 'node_modules'), 'dir');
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
  };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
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

function manifest(id, over = {}) {
  return {
    id,
    name: id,
    version: '1.0.0',
    category: 'TEST',
    profileType: 'TEST',
    enabled: true,
    ipc: { invoke: [], send: [], on: [] },
    ...over,
  };
}

async function boot({ id = 'express-fixture', backend, manifestOver = {}, processRuntime = true } = {}) {
  const sandbox = makeSandbox();
  writeExternalPlugin(sandbox, manifest(id, manifestOver), backend);

  const log = makeLog();
  const ipc = makeFakeIpc();
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  const { server, port } = await listen(app);

  const pm = new PluginManager(sandbox.appRoot, log, { ipc, processRuntime });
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
    secretService: () => ({ secrets: [] }),
    expressApp: () => app,
    settings: () => ({}),
  };

  const teardown = async () => {
    for (const [, plugin] of pm.plugins) {
      if (plugin.runtime) {
        try { await plugin.runtime.stop(); } catch {}
      }
    }
    await closeServer(server);
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  };

  try {
    await pm.loadAll(context);
    // #317: loadAll prepares only. The express routes exist once the child ran.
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
    app,
    server,
    base: `http://127.0.0.1:${port}`,
    plugin: pm.plugins.get(id),
    teardown,
  };
}

// ── tests ──────────────────────────────────────────────────────────────
test('serves a json route registered by the plugin', async (t) => {
  const h = await boot({
    backend: `
module.exports = {
  createRoutes(ctx) {
    const app = typeof ctx.expressApp === 'function' ? ctx.expressApp() : ctx.expressApp;
    app.post('/api/v1/echo', (req, res) => res.json({ body: req.body }));
  },
};
`,
  });
  t.after(() => h.teardown());

  const res = await fetch(`${h.base}/api/v1/echo`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hello: 'world' }),
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /application\/json/);
  assert.deepEqual(await res.json(), { body: { hello: 'world' } });
});

test('passes route params to the plugin', async (t) => {
  const h = await boot({
    backend: `
module.exports = {
  createRoutes(ctx) {
    const app = typeof ctx.expressApp === 'function' ? ctx.expressApp() : ctx.expressApp;
    app.get('/api/v1/x/:id', (req, res) => res.json({ id: req.params.id, paramKeys: Object.keys(req.params) }));
  },
};
`,
  });
  t.after(() => h.teardown());

  const res = await fetch(`${h.base}/api/v1/x/abc-123`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { id: 'abc-123', paramKeys: ['id'] });
});

test('refuses a route outside the api prefix', async (t) => {
  const h = await boot({
    backend: `
module.exports = {
  createRoutes(ctx) {
    const app = typeof ctx.expressApp === 'function' ? ctx.expressApp() : ctx.expressApp;
    app.get('/evil', (req, res) => res.json({ pwned: true }));
  },
};
`,
  });
  t.after(() => h.teardown());

  await waitFor(() => logText(h.log).includes('PLUGIN_ROUTE_OUTSIDE_API'));

  const res = await fetch(`${h.base}/evil`);
  assert.equal(res.status, 404);
});

test('refuses a duplicate route', async (t) => {
  const h = await boot({
    backend: `
module.exports = {
  createRoutes(ctx) {
    const app = typeof ctx.expressApp === 'function' ? ctx.expressApp() : ctx.expressApp;
    app.get('/api/v1/dup', (req, res) => res.json({ which: 'first' }));
    app.get('/api/v1/dup', (req, res) => res.json({ which: 'second' }));
  },
};
`,
  });
  t.after(() => h.teardown());

  await waitFor(() => logText(h.log).includes('PLUGIN_ROUTE_TAKEN'));

  const res = await fetch(`${h.base}/api/v1/dup`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { which: 'first' });
});

test('streams a multipart upload through to multer', async (t) => {
  const h = await boot({
    manifestOver: { dependencies: ['multer'] },
    backend: `
module.exports = {
  createRoutes(ctx) {
    const app = typeof ctx.expressApp === 'function' ? ctx.expressApp() : ctx.expressApp;
    const multer = ctx.projectRequire('multer');
    const upload = multer();
    app.post('/api/v1/upload/:id', upload.single('uploadFiles'), (req, res) => {
      res.json({
        id: req.params.id,
        field: req.body.field,
        name: req.file && req.file.originalname,
        text: req.file && req.file.buffer.toString('utf8'),
      });
    });
  },
};
`,
  });
  t.after(() => h.teardown());

  const form = new FormData();
  form.append('field', 'value');
  form.append('uploadFiles', new Blob([Buffer.from('hello upload')]), 'hello.txt');

  const res = await fetch(`${h.base}/api/v1/upload/session-1`, {
    method: 'POST',
    body: form,
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    id: 'session-1',
    field: 'value',
    name: 'hello.txt',
    text: 'hello upload',
  });
});

test('streams a chunked response back to the client', async (t) => {
  const h = await boot({
    backend: `
const { Readable } = require('stream');

module.exports = {
  createRoutes(ctx) {
    const app = typeof ctx.expressApp === 'function' ? ctx.expressApp() : ctx.expressApp;
    app.get('/api/v1/stream', (req, res) => {
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('X-Test-Header', 'present');
      const source = Readable.from([
        Buffer.from('abc'),
        Buffer.from('defgh'),
      ]);
      source.pipe(res);
    });
  },
};
`,
  });
  t.after(() => h.teardown());

  const res = await fetch(`${h.base}/api/v1/stream`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-test-header'), 'present');
  assert.equal(res.headers.get('content-type'), 'application/octet-stream');
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.equal(bytes.length, 8);
  assert.equal(bytes.toString('utf8'), 'abcdefgh');
});

test('answers 503 after the plugin died', async (t) => {
  const h = await boot({
    backend: `
module.exports = {
  createRoutes(ctx) {
    const app = typeof ctx.expressApp === 'function' ? ctx.expressApp() : ctx.expressApp;
    app.get('/api/v1/after-death', (req, res) => res.json({ ok: true }));
  },
};
`,
  });
  t.after(() => h.teardown());

  const alive = await fetch(`${h.base}/api/v1/after-death`);
  assert.equal(alive.status, 200);

  h.plugin.runtime.transport.kill('SIGKILL');
  await waitFor(() => h.plugin.loaded === false);

  const res = await fetch(`${h.base}/api/v1/after-death`);
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: { code: 'PLUGIN_RUNTIME_GONE' } });
});

test('rejects a body over the size cap', async (t) => {
  const app = express();
  app.use(express.json());
  const { server, port } = await listen(app);
  const bridge = new ExpressBridge({
    expressApp: app,
    log: makeLog(),
    pluginId: 'cap-fixture',
    sendToChild: () => {},
    maxBodyBytes: 1024,
  });
  t.after(async () => {
    bridge.dispose();
    await closeServer(server);
  });

  const registered = await new Promise((resolve) => {
    bridge.registerRoute({
      method: 'post',
      path: '/api/v1/too-big',
      reply: (ok, error) => resolve({ ok, error }),
    });
  });
  assert.equal(registered.ok, true);

  const res = await fetch(`http://127.0.0.1:${port}/api/v1/too-big`, {
    method: 'POST',
    headers: { 'content-type': 'multipart/form-data; boundary=----yaet' },
    body: Buffer.alloc(4096, 'a'),
  });
  assert.equal(res.status, 413);
  assert.deepEqual(await res.json(), { error: { code: 'PLUGIN_REQUEST_TOO_LARGE' } });
});

test('keeps app.use local and parses the query string', async (t) => {
  const h = await boot({
    backend: `
module.exports = {
  createRoutes(ctx) {
    const app = typeof ctx.expressApp === 'function' ? ctx.expressApp() : ctx.expressApp;
    app.use((req, res, next) => { req.stamped = 'local-mw'; next(); });
    app.get('/api/v1/with-query', (req, res) => res.json({
      mw: req.stamped, query: req.query,
    }));
  },
};
`,
  });
  t.after(() => h.teardown());

  const res = await fetch(`${h.base}/api/v1/with-query?mode=deep&n=2`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    mw: 'local-mw',
    query: { mode: 'deep', n: '2' },
  });

  // A middleware is not a route: main must not have been told about it.
  assert.equal(logText(h.log).includes('PLUGIN_ROUTE_METHOD_INVALID'), false);
});

test('fails loudly on response helpers that need a real socket', async (t) => {
  const h = await boot({
    backend: `
module.exports = {
  createRoutes(ctx) {
    const app = typeof ctx.expressApp === 'function' ? ctx.expressApp() : ctx.expressApp;
    app.get('/api/v1/sendfile', (req, res) => res.sendFile('/etc/hostname'));
  },
};
`,
  });
  t.after(() => h.teardown());

  const res = await fetch(`${h.base}/api/v1/sendfile`);
  assert.equal(res.status, 500);
  const body = await res.json();
  assert.equal(body.error.code, 'PLUGIN_CAPABILITY_NOT_IMPLEMENTED');
});

test('never forwards credentials to the plugin', async (t) => {
  const h = await boot({
    backend: `
module.exports = {
  createRoutes(ctx) {
    const app = typeof ctx.expressApp === 'function' ? ctx.expressApp() : ctx.expressApp;
    app.post('/api/v1/headers', (req, res) => res.json({ headers: req.headers }));
  },
};
`,
  });
  t.after(() => h.teardown());

  const res = await fetch(`${h.base}/api/v1/headers`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-token': 'the-per-launch-token',
      cookie: 'session=secret',
      authorization: 'Bearer secret',
      'user-agent': 'yaet-test',
    },
    body: JSON.stringify({ a: 1 }),
  });
  assert.equal(res.status, 200);
  const { headers } = await res.json();

  assert.equal(headers['x-api-token'], undefined);
  assert.equal(headers.cookie, undefined);
  assert.equal(headers.authorization, undefined);
  // The ones a plugin legitimately needs still arrive.
  assert.match(headers['content-type'], /application\/json/);
  assert.equal(headers['user-agent'], 'yaet-test');
});

test('does not proxy routes when the runtime flag is off', async (t) => {
  const h = await boot({
    processRuntime: false,
    backend: `
module.exports = {
  createRoutes(ctx) {
    const app = typeof ctx.expressApp === 'function' ? ctx.expressApp() : ctx.expressApp;
    app.get('/api/v1/live', (req, res) => res.json({ live: true }));
  },
};
`,
  });
  t.after(() => h.teardown());

  assert.ok(h.plugin.module, 'in-process plugin should expose its module');
  assert.equal(h.plugin.loaded, true);
  assert.equal(h.plugin.runtime, undefined);

  const res = await fetch(`${h.base}/api/v1/live`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { live: true });
});

// ── #320 lazy express prefixes ─────────────────────────────────────────
// A plugin with `expressPrefix` has no forwarder in main until its child
// starts. These tests pin the middleware that closes that race.

test('starts a not-yet-started plugin on its declared prefix and serves the route', async (t) => {
  const app = express();
  const { server, port } = await listen(app);
  t.after(() => closeServer(server));

  let starts = 0;
  registerLazyPrefix('/api/v1/ftp', {
    pluginId: 'ftp-file-explorer',
    isStarted: () => false,
    start: async () => {
      starts += 1;
      app.get('/api/v1/ftp/:id', (req, res) => res.json({ id: req.params.id, started: true }));
    },
  });
  installLazyPrefixMiddleware(app);

  const res = await fetch(`http://127.0.0.1:${port}/api/v1/ftp/session-1`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { id: 'session-1', started: true });
  assert.equal(starts, 1);
});

test('N concurrent requests under a prefix share one start', async (t) => {
  const app = express();
  const { server, port } = await listen(app);
  t.after(() => closeServer(server));

  let starts = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  registerLazyPrefix('/api/v1/sftp', {
    pluginId: 'sftp-file-explorer',
    isStarted: () => false,
    start: async () => {
      starts += 1;
      await gate;
      app.get('/api/v1/sftp/:id', (req, res) => res.json({ id: req.params.id }));
    },
  });
  installLazyPrefixMiddleware(app);

  const requests = Array.from({ length: 8 }, (_, i) => (
    fetch(`http://127.0.0.1:${port}/api/v1/sftp/s-${i}`)
  ));
  await delay(50);
  assert.equal(starts, 1, 'the first request must own the only start');
  release();

  const responses = await Promise.all(requests);
  for (const res of responses) assert.equal(res.status, 200);
  assert.equal(starts, 1, 'no second fork for the same prefix');
});

test('an already started plugin is not re-entered and is forwarded unchanged', async (t) => {
  const app = express();
  const { server, port } = await listen(app);
  t.after(() => closeServer(server));

  let starts = 0;
  app.get('/api/v1/scp/:id', (req, res) => res.json({ id: req.params.id, marker: 'forwarded' }));
  registerLazyPrefix('/api/v1/scp', {
    pluginId: 'scp-file-explorer',
    isStarted: () => true,
    start: async () => { starts += 1; },
  });
  installLazyPrefixMiddleware(app);

  const res = await fetch(`http://127.0.0.1:${port}/api/v1/scp/session-9`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { id: 'session-9', marker: 'forwarded' });
  assert.equal(starts, 0);
});

test('a path outside every declared prefix 404s and starts nothing', async (t) => {
  const app = express();
  const { server, port } = await listen(app);
  t.after(() => closeServer(server));

  let starts = 0;
  registerLazyPrefix('/api/v1/samba', {
    pluginId: 'samba-file-explorer',
    isStarted: () => false,
    start: async () => { starts += 1; },
  });
  installLazyPrefixMiddleware(app);

  const res = await fetch(`http://127.0.0.1:${port}/api/v1/other/anything`);
  assert.equal(res.status, 404);
  assert.equal(starts, 0);
});

test('a start failure answers 503 with the code and plugin id', async (t) => {
  const app = express();
  const { server, port } = await listen(app);
  t.after(() => closeServer(server));

  registerLazyPrefix('/api/v1/ftp', {
    pluginId: 'ftp-file-explorer',
    isStarted: () => false,
    start: async () => {
      throw Object.assign(new Error('backend exploded'), { code: 'PLUGIN_RUNTIME_START_FAILED' });
    },
  });
  installLazyPrefixMiddleware(app);

  const res = await fetch(`http://127.0.0.1:${port}/api/v1/ftp/session-1`);
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), {
    error: {
      code: 'PLUGIN_RUNTIME_START_FAILED',
      plugin: 'ftp-file-explorer',
      message: 'backend exploded',
    },
  });
  assert.equal(getRegistry(app).size, 0, 'nothing may be mounted after a failed start');
});

test('a real lazy plugin that exits before ready answers 503 and is never required in-process', async (t) => {
  const sandbox = makeSandbox();
  writeExternalPlugin(
    sandbox,
    manifest('probe-file-explorer', { expressPrefix: '/api/v1/probe' }),
    `module.exports = {
  createRoutes() {
    process.exit(3);
  },
};
`,
  );

  const log = makeLog();
  const app = express();
  const { server, port } = await listen(app);
  const pm = new PluginManager(sandbox.appRoot, log, {
    ipc: makeFakeIpc(),
    externalDir: sandbox.externalDir,
  });
  pm.discover();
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
    expressApp: () => app,
    settings: () => ({}),
  });
  installLazyPrefixMiddleware(app);

  t.after(async () => {
    await pm.stopAll();
    await closeServer(server);
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  });

  const res = await fetch(`http://127.0.0.1:${port}/api/v1/probe/session-1`);
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.error.code, 'PLUGIN_RUNTIME_START_FAILED');
  assert.equal(body.error.plugin, 'probe-file-explorer');
  const plugin = pm.plugins.get('probe-file-explorer');
  assert.equal(plugin.loaded, false);
  assert.equal(plugin.module, null, 'the backend must never be required in main');
});

test('duplicate expressPrefix is refused at load time, never last-one-wins', async (t) => {
  const sandbox = makeSandbox();
  writeExternalPlugin(sandbox, manifest('dup-a', { expressPrefix: '/api/v1/shared' }), 'module.exports = { createRoutes() {} };');
  writeExternalPlugin(sandbox, manifest('dup-b', { expressPrefix: '/api/v1/shared' }), 'module.exports = { createRoutes() {} };');
  fs.writeFileSync(path.join(sandbox.externalDir, 'enabled.json'), JSON.stringify({ 'dup-a': true, 'dup-b': true }));

  const log = makeLog();
  const pm = new PluginManager(sandbox.appRoot, log, {
    ipc: makeFakeIpc(),
    externalDir: sandbox.externalDir,
  });
  t.after(async () => {
    await pm.stopAll();
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  });

  pm.discover();

  const present = ['dup-a', 'dup-b'].filter((id) => pm.plugins.has(id));
  assert.equal(present.length, 1, 'exactly one plugin may own the prefix');
  const skipped = present[0] === 'dup-a' ? 'dup-b' : 'dup-a';
  assert.match(logText(log), new RegExp(`${skipped} refused expressPrefix '/api/v1/shared': already claimed`));
});

test('invalid expressPrefix shapes are refused at discovery', async (t) => {
  const sandbox = makeSandbox();
  const bad = ['/v1/no-api', '/api/v1/trailing/', '/api/v1/:id', '/api/v1/*'];
  for (const [i, prefix] of bad.entries()) {
    writeExternalPlugin(sandbox, manifest(`bad-${i}`, { expressPrefix: prefix }), 'module.exports = { createRoutes() {} };');
  }
  fs.writeFileSync(path.join(sandbox.externalDir, 'enabled.json'), JSON.stringify(
    Object.fromEntries(bad.map((_, i) => [`bad-${i}`, true])),
  ));

  const log = makeLog();
  const pm = new PluginManager(sandbox.appRoot, log, {
    ipc: makeFakeIpc(),
    externalDir: sandbox.externalDir,
  });
  t.after(async () => {
    await pm.stopAll();
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  });

  pm.discover();
  assert.equal(pm.plugins.size, 0);
  assert.match(logText(log), /must be a string starting with \/api\//);
  assert.match(logText(log), /must not end with a slash/);
  assert.match(logText(log), /must not contain : params/);
  assert.match(logText(log), /must not contain \* wildcards/);
});

test('sequential requests start once even without an explicit isStarted probe', async (t) => {
  const app = express();
  const { server, port } = await listen(app);
  t.after(() => closeServer(server));

  let starts = 0;
  registerLazyPrefix('/api/v1/samba', {
    pluginId: 'samba-file-explorer',
    start: async () => {
      starts += 1;
      app.get('/api/v1/samba/:id', (req, res) => res.json({ id: req.params.id }));
    },
  });
  installLazyPrefixMiddleware(app);

  const first = await fetch(`http://127.0.0.1:${port}/api/v1/samba/a`);
  const second = await fetch(`http://127.0.0.1:${port}/api/v1/samba/b`);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(starts, 1);
});
