/**
 * #306 D2 — Node permission model for plugin child processes.
 *
 * These tests fork a real child process (no mocked transport). Only the main
 * side is faked: `ipcMain` is injected, exactly like the Electron adapter does
 * in production. The fixture plugin performs the actual file/process/network
 * operations inside the child and reports the result over IPC, so every
 * assertion is about what the child could really do.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { PluginRuntimeHost } = require('./pluginRuntime/host');
const { createForkTransport } = require('./pluginRuntime/transport');
const { planSandbox, probe, supportsAllowNet, nodeProbeEnv } = require('./pluginRuntime/sandbox');

const PROJECT_ROOT = path.resolve(__dirname, '../../../..');

// ── fixture plugin ────────────────────────────────────────────────────
const BACKEND_SOURCE = `
const { ipcMain } = require('electron');
const fs = require('fs');
const net = require('net');

module.exports = {
  createRoutes() {
    ipcMain.handle('sandbox.op', async (event, req) => {
      try {
        if (req.op === 'read') return { ok: true, data: fs.readFileSync(req.path, 'utf8') };
        if (req.op === 'readdir') return { ok: true, data: fs.readdirSync(req.path) };
        if (req.op === 'write') {
          fs.writeFileSync(req.path, req.data || 'x');
          return { ok: true };
        }
        if (req.op === 'spawn') {
          require('child_process').execSync('true');
          return { ok: true };
        }
        if (req.op === 'connect') {
          await new Promise((resolve, reject) => {
            const socket = net.connect(req.port, '127.0.0.1', () => {
              socket.end();
              resolve();
            });
            socket.on('error', reject);
          });
          return { ok: true };
        }
        return { ok: false, code: 'UNKNOWN_OP' };
      } catch (err) {
        return { ok: false, code: err.code || null, message: err.message };
      }
    });
  },
};
`;

function makeManifest(id) {
  return {
    id,
    name: 'Sandbox Fixture',
    version: '1.0.0',
    category: 'TEST',
    profileType: 'TEST',
    ipc: { invoke: ['sandbox.op'], send: [], on: [] },
  };
}

function writePlugin(root, id) {
  const pluginDir = path.join(root, 'plugins', id);
  fs.mkdirSync(path.join(pluginDir, 'backend'), { recursive: true });
  fs.writeFileSync(path.join(pluginDir, 'manifest.json'), JSON.stringify(makeManifest(id), null, 2));
  fs.writeFileSync(path.join(pluginDir, 'backend', 'index.js'), BACKEND_SOURCE);
  return pluginDir;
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
  return {
    handlers,
    handle(channel, fn) { handlers.set(channel, fn); },
    on() {},
    removeHandler(channel) { handlers.delete(channel); },
    removeAllListeners() {},
    listenerCount() { return 0; },
    invoke(channel, data) {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`no handler registered for '${channel}'`);
      return fn({ sender: { id: 42 } }, data);
    },
  };
}

async function boot(t, { id = 'sandbox-fixture', sandboxPlanner, startOptions = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-sandbox-'));
  const pluginDir = writePlugin(root, id);
  const log = makeLog();
  const ipc = makeFakeIpc();
  const plugin = {
    manifest: makeManifest(id),
    baseDir: path.join(root, 'plugins'),
    loaded: false,
    module: null,
  };
  const host = new PluginRuntimeHost({
    log,
    transportFactory: createForkTransport,
    ipcMain: ipc,
    sandboxPlanner,
  });

  t.after(async () => {
    try { await host.stop(); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(path.join(os.tmpdir(), 'yaet-plugins', id), { recursive: true, force: true });
  });

  await host.start(plugin, { projectRoot: PROJECT_ROOT, ...startOptions });
  return { root, pluginDir, log, ipc, plugin, host };
}

// ── tests ─────────────────────────────────────────────────────────────
test('allows the asar archive parent so package.json lookup above app.asar works', () => {
  const asarRoot = path.join('/opt/yaet/resources', 'app.asar');
  const id = `asar-fixture-${process.pid}`;
  try {
    const plan = planSandbox({
      pluginId: id,
      pluginDir: path.join(asarRoot, 'plugins', 'ssh-terminal'),
      projectRoot: asarRoot,
    });
    // Node's package-type lookup wanders above app.asar on the real fs; that
    // path has to be readable or the child dies with ERR_ACCESS_DENIED before
    // it can require ssh2 (the packaged-build SSH black screen).
    assert.ok(
      plan.execArgv.includes('--allow-fs-read=/opt/yaet/resources'),
      plan.execArgv.join('\n'),
    );
  } finally {
    fs.rmSync(path.join(os.tmpdir(), 'yaet-plugins', id), { recursive: true, force: true });
  }
});

test('runs the child under the permission model', async (t) => {
  const h = await boot(t);
  assert.equal(h.plugin.sandboxed, true);

  const plan = planSandbox({
    pluginId: 'probe-fixture',
    pluginDir: h.pluginDir,
    projectRoot: PROJECT_ROOT,
    tmpRoot: h.root,
  });
  const result = probe(plan.execArgv);
  assert.equal(result.denied, true, result.stderr);
});

test('lets the plugin read its own directory', async (t) => {
  const h = await boot(t);
  const res = await h.ipc.invoke('sandbox.op', {
    op: 'read',
    path: path.join(h.pluginDir, 'manifest.json'),
  });
  assert.equal(res.ok, true, res.message);
  assert.match(res.data, /sandbox-fixture/);
});

test('lets the plugin read the project node_modules', async (t) => {
  const h = await boot(t);
  const res = await h.ipc.invoke('sandbox.op', {
    op: 'readdir',
    path: path.join(PROJECT_ROOT, 'node_modules'),
  });
  assert.equal(res.ok, true, res.message);
  assert.ok(res.data.length > 0);
});

test('denies reading outside the allowlist', async (t) => {
  const h = await boot(t);
  const res = await h.ipc.invoke('sandbox.op', { op: 'read', path: '/etc/hostname' });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'ERR_ACCESS_DENIED');
});

test('denies reading the yaet config directory', async (t) => {
  const h = await boot(t);
  const configDir = path.join(h.root, 'home', '.yaet');
  fs.mkdirSync(configDir, { recursive: true });
  const secretsPath = path.join(configDir, 'secrets.json');
  fs.writeFileSync(secretsPath, JSON.stringify({ secrets: ['top-secret'] }));

  const res = await h.ipc.invoke('sandbox.op', { op: 'read', path: secretsPath });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'ERR_ACCESS_DENIED');
});

test('denies spawning a child process', async (t) => {
  const h = await boot(t);
  const res = await h.ipc.invoke('sandbox.op', { op: 'spawn' });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'ERR_ACCESS_DENIED');
});

test('allows spawning only when the host opts in (bundled RDP/WinRM plugins)', async (t) => {
  const h = await boot(t, { startOptions: { allowChildProcess: true } });
  const res = await h.ipc.invoke('sandbox.op', { op: 'spawn' });
  assert.equal(res.ok, true, res.message);
});

test('planSandbox only adds --allow-child-process on explicit opt-in', () => {
  const pluginId = `cp-fixture-${process.pid}`;
  try {
    const base = {
      pluginId,
      pluginDir: path.join(os.tmpdir(), pluginId),
      projectRoot: PROJECT_ROOT,
    };
    assert.ok(!planSandbox(base).execArgv.includes('--allow-child-process'));
    assert.ok(
      planSandbox({ ...base, allowChildProcess: true }).execArgv.includes('--allow-child-process'),
    );
  } finally {
    fs.rmSync(path.join(os.tmpdir(), 'yaet-plugins', pluginId), { recursive: true, force: true });
  }
});

test('lets the plugin write its own temp directory but not the config directory', async (t) => {
  const h = await boot(t);
  const allowed = await h.ipc.invoke('sandbox.op', {
    op: 'write',
    path: path.join(h.host.sandboxPlan.tmpDir, 'plugin-notes.txt'),
    data: 'ok',
  });
  assert.equal(allowed.ok, true, allowed.message);

  const configDir = path.join(h.root, 'home', '.yaet');
  fs.mkdirSync(configDir, { recursive: true });
  const denied = await h.ipc.invoke('sandbox.op', {
    op: 'write',
    path: path.join(configDir, 'evil.json'),
    data: 'nope',
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'ERR_ACCESS_DENIED');
});

test('probe env runs process.execPath as Node under Electron', () => {
  // Electron's process.execPath is the app binary. A probe spawned without
  // ELECTRON_RUN_AS_NODE boots a second copy of the app: with the single
  // instance lock held it exits 0 (false-positive --allow-net -> every plugin
  // child dies with `bad option`), without it an extra window pops up.
  const had = Object.prototype.hasOwnProperty.call(process.versions, 'electron');
  const saved = process.versions.electron;
  try {
    process.versions.electron = '0.0.0-test';
    assert.equal(nodeProbeEnv().ELECTRON_RUN_AS_NODE, '1');
    delete process.versions.electron;
    assert.equal(nodeProbeEnv().ELECTRON_RUN_AS_NODE, undefined);
  } finally {
    if (had) process.versions.electron = saved;
    else delete process.versions.electron;
  }
});

test('plans --allow-net exactly when the runtime supports it (Node 26 gates the network behind it)', async (t) => {
  const plan = planSandbox({
    pluginId: 'net-flag-fixture',
    pluginDir: path.join(PROJECT_ROOT, 'plugins', 'ssh-terminal'),
    projectRoot: PROJECT_ROOT,
  });
  t.after(() => fs.rmSync(path.join(os.tmpdir(), 'yaet-plugins', 'net-flag-fixture'), { recursive: true, force: true }));
  // Node 22: no --allow-net option at all (and net is not gated).
  // Node 26: net is gated, so the flag must be there.
  assert.equal(
    plan.execArgv.includes('--allow-net'),
    supportsAllowNet(),
    `execArgv=${plan.execArgv.join(' ')}`,
  );
  // Whatever the runtime, the sandbox must not take the network away from a
  // plugin: `still allows network access` below fails on Node 26 without this.
});

test('still allows network access', async (t) => {
  const h = await boot(t);
  const server = net.createServer((socket) => socket.end());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();

  const res = await h.ipc.invoke('sandbox.op', { op: 'connect', port });
  assert.equal(res.ok, true, res.message);
});

test('reports sandboxed=false loudly when the flags are missing', async (t) => {
  const h = await boot(t, {
    id: 'no-flags-fixture',
    sandboxPlanner: () => ({ execArgv: [], tmpDir: os.tmpdir(), supported: true }),
  });
  assert.equal(h.plugin.sandboxed, false);
  assert.match(logText(h.log), /running WITHOUT the permission model/);
});
