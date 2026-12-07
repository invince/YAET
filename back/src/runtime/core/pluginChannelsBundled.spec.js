/**
 * The preload channel allowlist is the only thing standing between a bundled
 * plugin's frontend and main, and it is fed from the plugin manifests — so it is
 * worth pinning what exactly it is fed.
 *
 * The failure this guards: #289 step 2 removed the union wholesale, which took
 * the *bundled* plugins' channels with it. `session.open.terminal.ssh` stopped
 * being sendable, so the SSH tab mounted xterm and stayed black with no error
 * anywhere (#284). Nothing failed loudly, because a dropped `send()` is silent.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-channels-'));
process.env.YAET_HOME = HOME;

const { PluginManager } = require('./pluginHost');

const log = { info() {}, warn() {}, error() {} };

/** Fake manager: we only need the maps the union reads. */
function managerWith(plugins) {
  const manager = Object.create(PluginManager.prototype);
  manager.plugins = new Map(Object.entries(plugins));
  return manager;
}

test('bundled plugin channels are allowed in the app document', () => {
  const manager = managerWith({
    'ssh-terminal': {
      source: 'bundled',
      manifest: { enabled: true, ipc: { send: ['session.open.terminal.ssh'], invoke: [], on: [] } },
    },
  });
  assert.deepEqual(manager.bundledIpcChannels().send, ['session.open.terminal.ssh']);
});

test('external plugin channels are not', () => {
  // An installed plugin runs in a yaet-plugin:// frame and reaches main through
  // plugins.rpc; exposing its channels to the app document would undo #289.
  const manager = managerWith({
    'ssh-terminal': {
      source: 'bundled',
      manifest: { enabled: true, ipc: { send: ['session.open.terminal.ssh'], invoke: [], on: [] } },
    },
    'evil-plugin': {
      source: 'external',
      manifest: { enabled: true, ipc: { send: ['get-api-token'], invoke: ['masterkey.export'], on: [] } },
    },
  });
  const channels = manager.bundledIpcChannels();
  assert.deepEqual(channels.send, ['session.open.terminal.ssh']);
  assert.deepEqual(channels.invoke, []);
});

test('disabled bundled plugins contribute nothing', () => {
  const manager = managerWith({
    'off': { source: 'bundled', manifest: { enabled: false, ipc: { send: ['x'], invoke: [], on: [] } } },
  });
  assert.deepEqual(manager.bundledIpcChannels(), { send: [], invoke: [], on: [] });
});

test('channels are de-duplicated across plugins', () => {
  const manager = managerWith({
    a: { source: 'bundled', manifest: { enabled: true, ipc: { send: ['terminal.input'], invoke: [], on: ['terminal.output'] } } },
    b: { source: 'bundled', manifest: { enabled: true, ipc: { send: ['terminal.input'], invoke: [], on: ['terminal.output'] } } },
  });
  const channels = manager.bundledIpcChannels();
  assert.deepEqual(channels.send, ['terminal.input']);
  assert.deepEqual(channels.on, ['terminal.output']);
});

test('the real tree ships the ssh channel the terminal tab needs', () => {
  // Not a mock: read the manifests that actually ship, so deleting the channel
  // from plugins/ssh-terminal/manifest.json fails here instead of at runtime.
  const manager = new PluginManager(path.resolve(__dirname, '../../..'), log);
  manager.discover();
  const channels = manager.bundledIpcChannels();
  assert.ok(channels.send.includes('session.open.terminal.ssh'),
    `ssh-terminal must declare its open channel; got ${JSON.stringify(channels.send)}`);
  assert.ok(channels.send.includes('session.close.terminal.ssh'));
});
