/**
 * Coverage guarantee for the human entry table.
 *
 * Install the IPC audit wrapper on a fake `ipcMain`, then require every
 * `adapter/ipc/**` module and call its `init*` function. Every channel that
 * comes out must be in `ENTRY_VERBS` — except the three noisy fire-and-forget
 * listeners and channels declared by plugins (a separate namespace).
 *
 * If someone registers a new IPC channel without adding it to the table, this
 * test goes red and names the channel.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { installIpcAudit, NOISY_ON_CHANNELS } = require('./ipc');
const { ENTRY_VERBS } = require('../../policy/action');

const REPO_ROOT = path.join(__dirname, '..', '..', '..', '..', '..');
const IPC_DIR = path.join(REPO_ROOT, 'back', 'src', 'adapter', 'ipc');
const PLUGINS_DIR = path.join(REPO_ROOT, 'plugins');

// Hard-coded on purpose: a new noisy channel must be added here by a human
// (and reviewed), never silently skipped by the wrapper.
const NOISY_EXCEPTIONS = ['terminal.input', 'terminal.resize', 'log'];

const CLI_ENTRIES = ['cli:masterkey', 'cli:known-hosts', 'cli:cloud', 'cli:doctor', 'cli:upgrade'];

function fakeIpcMain() {
  return {
    handlers: new Map(),
    listeners: new Map(),
    handle(channel, fn) { this.handlers.set(channel, fn); },
    on(channel, fn) { this.listeners.set(channel, fn); },
    removeHandler(channel) { this.handlers.delete(channel); },
    removeAllListeners(channel) { this.listeners.delete(channel); },
  };
}

function fakeElectron(ipcMain) {
  const app = {
    on() {},
    getPath() { return os.tmpdir(); },
    getAppPath() { return REPO_ROOT; },
    getVersion() { return '0.0.0'; },
    quit() {},
    whenReady() { return Promise.resolve(); },
  };
  return {
    ipcMain,
    app,
    shell: { openPath: async () => ({ error: null }), openExternal() {} },
    dialog: {
      showMessageBox: async () => ({ response: 1 }),
      showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      showSaveDialog: async () => ({ canceled: true }),
    },
    BrowserWindow: { getFocusedWindow: () => null, getAllWindows: () => [] },
    webContents: { getFocusedWebContents: () => null, getAllWebContents: () => [] },
    globalShortcut: { register() {}, unregisterAll() {} },
    clipboard: { readText() { return ''; }, writeText() {} },
    nativeImage: { createFromPath: () => ({ resize: () => ({}) }) },
  };
}

function silentLog() {
  return { info() {}, warn() {}, error() {}, debug() {}, log() {} };
}

function readBundledPluginChannels() {
  const channels = new Set();
  if (!fs.existsSync(PLUGINS_DIR)) return [...channels];
  for (const entry of fs.readdirSync(PLUGINS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifestPath = path.join(PLUGINS_DIR, entry.name, 'manifest.json');
    if (!fs.existsSync(manifestPath)) continue;
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch { continue; }
    if (manifest.enabled === false) continue;
    const ipc = manifest.ipc || {};
    for (const ch of [...(ipc.send || []), ...(ipc.invoke || []), ...(ipc.on || [])]) {
      channels.add(ch);
    }
  }
  return [...channels].sort();
}

function registerAdapterChannels(ipcMain) {
  const log = silentLog();
  const noop = () => {};
  const settings = { general: {}, ai: {} };
  const mainWindow = { webContents: { send() {} }, isDestroyed: () => false };
  const runtime = {
    getApprovalManager: () => null,
    approvalManager: null,
    policyStore: {
      get: () => ({ defaults: {}, rules: [] }),
      getEffectiveRules: () => [],
      save: async () => {},
    },
    grantStore: { list: () => [], revoke: async () => {}, revokeScopePrefix: async () => {} },
    approvalQueue: { grants: new Map() },
  };
  const terminalMap = new Map();

  const load = (rel) => require(path.join(IPC_DIR, rel));

  load('ai/acpClient').initAcpClientIpcHandler(log);
  {
    const m = load('ai/aiChat');
    m.initAiIpcHandler(log);
    m.initAiChatIpcHandler(log, () => settings);
    m.initAiToolsIpcHandler(log, runtime, () => settings);
  }
  load('autoUpdater').initAutoUpdater(log, settings, () => ({ proxies: [] }), () => ({ secrets: [] }));
  load('backend').initBackend(log);
  load('clipboard').initClipboard(log, mainWindow);
  load('cloud').initCloudIpcHandler(log, () => ({ proxies: [] }), () => ({ secrets: [] }));
  load('commonIpc').initCommonIpc(log);
  load('configFiles').initConfigFilesIpcHandler(log, mainWindow, noop, noop, noop);
  load('customSession').initCustomSessionHandler(log);
  load('knownHosts').initKnownHostsIpcHandler(log, mainWindow);
  load('localFile').initLocalFileHandler(log, mainWindow);

  // Plugin manager's own core channels (plugins.list, …). Stub discovery so the
  // test never scans/writes plugin manifests; the dynamic plugin channels are
  // enumerated from the same manifests below.
  {
    const { PluginManager } = require('../../core/pluginHost');
    PluginManager.prototype.discover = function discoverStub() {};
    PluginManager.prototype.writeMergedManifest = function writeStub() {};
    load('pluginHandler').initPluginHandler(log, {});
  }

  load('security').initSecurityIpcHandler(log, {});
  load('settingBackup').initSettingBackupIpcHandler(log, mainWindow);
  load('tunnels').initTunnelsIpcHandler(log, runtime, mainWindow);
  load('policy').initPolicyIpcHandler(log, runtime);
  // #289: the plugin gate is an IPC entry too — its channels need verbs like any
  // other, and a channel added there must not slip past the coverage check.
  load('pluginRpc').initPluginRpc(ipcMain, { log, getManifest: () => null });
  load('terminal/localHandler').initLocalTerminalIpcHandler(settings, log, terminalMap, {});
  load('terminal/terminalHandler').initTerminalIpcHandler(log, terminalMap);
  load('security.mock').initSecurityIpcHandler(log);
}

function collect() {
  const ipcMain = fakeIpcMain();
  installIpcAudit({ ipcMain, log: silentLog() });
  const electron = fakeElectron(ipcMain);
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'electron') return electron;
    return originalLoad.apply(this, arguments);
  };

  try {
    registerAdapterChannels(ipcMain);

    const coreChannels = [
      ...ipcMain.handlers.keys(),
      ...ipcMain.listeners.keys(),
    ];
    const pluginChannels = readBundledPluginChannels();

    // A plugin must never be able to claim a core channel (or an entry verb)
    // and thereby borrow its classification. Fail before the map can hide a
    // collision.
    const coreSet = new Set(coreChannels);
    for (const channel of pluginChannels) {
      assert.ok(!coreSet.has(channel), `plugin channel collides with a core channel: ${channel}`);
      assert.ok(!ENTRY_VERBS[channel], `plugin channel collides with an entry verb: ${channel}`);
    }

    // Model the dynamic registration plugin backends perform at load time.
    // They are allowed (separate namespace) but must be counted exactly.
    for (const channel of pluginChannels) {
      ipcMain.handle(channel, () => undefined);
    }
    const registeredPluginChannels = pluginChannels.filter((c) => ipcMain.handlers.has(c));
    assert.equal(
      registeredPluginChannels.length,
      pluginChannels.length,
      'plugin channel count must equal the declared count',
    );

    return {
      coreChannels,
      pluginChannels,
      allChannels: [...new Set([...coreChannels, ...pluginChannels])],
    };
  } finally {
    Module._load = originalLoad;
  }
}

describe('entry coverage: every human IPC/CLI channel is classified', () => {
  let result;
  let tmpDir;
  let prevHome;
  let prevNodeEnv;
  let prevLog;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-entry-coverage-'));
    prevHome = process.env.YAET_HOME;
    prevNodeEnv = process.env.NODE_ENV;
    prevLog = process.env.YAET_AUDIT_LOG_PATH;
    process.env.YAET_HOME = tmpDir;
    process.env.YAET_AUDIT_LOG_PATH = path.join(tmpDir, 'audit.log');
    process.env.NODE_ENV = 'development';
    result = collect();
  });

  after(() => {
    if (prevHome === undefined) delete process.env.YAET_HOME; else process.env.YAET_HOME = prevHome;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevNodeEnv;
    if (prevLog === undefined) delete process.env.YAET_AUDIT_LOG_PATH; else process.env.YAET_AUDIT_LOG_PATH = prevLog;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('exceptions are exactly the hard-coded noisy channels', () => {
    assert.deepEqual([...NOISY_ON_CHANNELS].sort(), [...NOISY_EXCEPTIONS].sort());
  });

  it('channels that can weaken the policy are classified privilege', () => {
    // Editing a builtin rule's decision is the one UI action that can lower the
    // floor, so an unwritable audit log must stop it (human.js refuses privilege
    // actions when the ingress line cannot be written).
    assert.equal(ENTRY_VERBS['policy.set-builtin-decision'], 'privilege');
    // Revoking only tightens, so it stays an ordinary write.
    assert.equal(ENTRY_VERBS['policy.revoke-grant'], 'files.write');
    assert.equal(ENTRY_VERBS['policy.revoke-grant-prefix'], 'files.write');
  });

  it('every registered core channel is in ENTRY_VERBS (or is a noisy listener)', () => {
    const missing = result.coreChannels.filter(
      (channel) => !ENTRY_VERBS[channel] && !NOISY_EXCEPTIONS.includes(channel),
    );
    assert.deepEqual(missing, [], `channels missing from ENTRY_VERBS: ${missing.join(', ')}`);
  });

  it('prints plugin channels and allows them as a separate namespace', () => {
    for (const channel of result.pluginChannels) {
      // Visibly reported: this is the exemption, not a silent pass.
      process.stdout.write(`[entryCoverage] plugin channel: ${channel}\n`);
    }
    assert.ok(result.pluginChannels.length > 0, 'expected bundled plugins to declare channels');
  });

  it('all five CLI subcommands are in ENTRY_VERBS', () => {
    for (const entry of CLI_ENTRIES) {
      assert.ok(ENTRY_VERBS[entry], `missing CLI entry: ${entry}`);
    }
  });
});

module.exports = { collect };
