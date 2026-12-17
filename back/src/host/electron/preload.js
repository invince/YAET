// P0-S3: sandbox:true — preload runs WITHOUT Node.js. Only require('electron')
// works here (plus a limited `process`, e.g. process.platform). Never add
// path/fs/os or any other Node builtin: the script will fail to load and
// window.electronAPI will be undefined.
const { contextBridge, ipcRenderer } = require('electron');

// ── Core IPC channels (always allowed) ──────────────────────────────────────

const CORE_SEND_CHANNELS = [
  'plugins.rpcSend',
  'log',
  'open-url',
  'session.open.terminal.local',
  'session.close.terminal.local',
  'session.open.terminal.winrm',
  'session.close.terminal.winrm',
  'terminal.input',
  'terminal.resize',
  'session.open.rd.rdp',
  'session.open.rd.spice',
  'session.disconnect.rd.vnc',
  'session.disconnect.rd.spice',
  'session.open.custom',
  'session.close.custom',
  'settings.save',
  'settings.reload',
  'profiles.save',
  'profiles.reload',
  'secrets.save',
  'secrets.reload',
  'cloud.save',
  'cloud.reload',
  'proxies.save',
  'proxies.reload',
  'tunnels.save',
  'tunnels.reload',
  'trigger-native-clipboard-paste',
  'check-for-updates',
  'ai.command-approved',
  'ai.command-rejected',
  'policy.approval-approved',
  'policy.approval-rejected',
  'ai.cancel-chat',
  'session.close.fe.webdav',
];

const CORE_INVOKE_CHANNELS = [
  'settings.get',
  'terminal.notify',
  'session.record.start',
  'session.record.stop',
  'session.record.status',
  'app.startup-error',
  'plugins.list',
  'plugins.getMergedManifest',
  'plugins.rpc',
  'plugins.getExternalDir',
  'plugins.readFrontend',
  'plugins.frameSession',
  'plugins.reloadExternal',
  'plugins.listExamples',
  'plugins.installExamples',
  'plugins.enable',
  'plugins.disable',
  'acp.send',
  'acp.fetch-models',
  'acp.close',
  'ai.fetch-models',
  'ai.send-chat',
  'ai.send-with-tools',
  'ai.send-chat-stream',
  'ai.read-context-file',
  'session.open.rd.vnc',
  'session.open.rd.spice',
  'session.fe.scp.register',
  'session.fe.ftp.register',
  'session.fe.samba.register',
  'session.fe.sftp.register',
  'session.fe.webdav.register',
  'fe.list.webdav',
  'fe.read.webdav',
  'fe.write.webdav',
  'fe.delete.webdav',
  'fe.rename.webdav',
  'masterkey.save',
  'masterkey.exists',
  'masterkey.match',
  'masterkey.change',
  'masterkey.delete',
  'crypto.encrypt',
  'crypto.decrypt',
  'cloud.upload',
  'cloud.download',
  'setting.backup',
  'setting.backup.restore',
  'local-file.save-temp',
  'local-file.open',
  'local-file.read',
  'local-file.watch',
  'local-file.unwatch',
  'get-api-token',
  'tunnels.list',
  'tunnels.start',
  'tunnels.stop',
  'tunnels.stop-all',
  'known-hosts.list',
  'known-hosts.add',
  'known-hosts.remove',
  'known-hosts.import',
  'cipher.status',
  'cipher.upgrade',
  'policy.get',
  'policy.set-builtin-decision',
  'policy.revoke-grant',
  'policy.revoke-grant-prefix',
];

const CORE_ON_CHANNELS = [
  'error',
  'terminal.output',
  'clipboard-paste',
  'local-file.changed',
  'settings.loaded',
  'profiles.loaded',
  'secrets.loaded',
  'cloud.loaded',
  'proxies.loaded',
  'tunnels.loaded',
  'masterkey-changed',
  'acp.chunk',
  'ai.tool-progress',
  'ai.command-pending',
  'policy.approval-pending',
  'policy.approval-approved',
  'policy.approval-rejected',
  'ai.web-chunk',
  'tunnels.status-changed',
];

// ── Bundled plugin channels (loaded from main, synchronously) ───────────────
// The sandboxed preload has no fs, so it asks the main process — which owns the
// manifests — for the channels the *bundled* plugins declare. Bundled plugins
// ship with the app and their frontends run in this document, so their channels
// belong here.
//
// External (user-installed) plugins are deliberately absent (#289): their UI runs
// in a `yaet-plugin://` frame with no preload and reaches main only through
// `plugins.rpc`, where the plugin id, manifest and crown-jewel rules are checked
// again. Adding their channels to this union is exactly the hole that refactor
// closed — do not "simplify" by reading the merged manifest instead of the
// bundled-only one.
//
// Fail closed: core channels only, if main is not ready.
function loadPluginChannels() {
  try {
    const ipc = ipcRenderer.sendSync('plugins.getMergedManifestSync');
    if (ipc && Array.isArray(ipc.send) && Array.isArray(ipc.invoke) && Array.isArray(ipc.on)) {
      return ipc;
    }
  } catch {
    // main handler not registered yet — core channels only
  }
  return { send: [], invoke: [], on: [] };
}

const pluginIpc = loadPluginChannels();

const ALLOWED_SEND_CHANNELS = [...CORE_SEND_CHANNELS, ...pluginIpc.send];
const ALLOWED_INVOKE_CHANNELS = [...CORE_INVOKE_CHANNELS, ...pluginIpc.invoke];
const ALLOWED_ON_CHANNELS = [...CORE_ON_CHANNELS, ...pluginIpc.on];

// ── Context Bridge ──────────────────────────────────────────────────────────

// The local API port is injected by the main process (`additionalArguments`), so a
// second instance / an e2e run can use a port that is actually free.
const API_PORT = (() => {
  const arg = process.argv.find((a) => String(a).startsWith('--yaet-api-port='));
  const port = arg ? Number(String(arg).split('=')[1]) : NaN;
  return Number.isFinite(port) && port > 0 ? port : 13012;
})();

contextBridge.exposeInMainWorld('electronAPI', {
  platform: process.platform,
  apiPort: API_PORT,
  apiBaseUrl: `http://localhost:${API_PORT}/api`,
  send(channel, data) {
    if (ALLOWED_SEND_CHANNELS.includes(channel)) {
      ipcRenderer.send(channel, data);
    }
  },

  invoke(channel, data) {
    if (ALLOWED_INVOKE_CHANNELS.includes(channel)) {
      return ipcRenderer.invoke(channel, data);
    }
    return Promise.reject(new Error(`Invoke channel '${channel}' is not allowed`));
  },

  on(channel, callback) {
    if (ALLOWED_ON_CHANNELS.includes(channel)) {
      ipcRenderer.on(channel, (_event, ...args) => {
        const data = args[0];
        callback({ sender: null }, data);
      });
    }
  },

  removeAllListeners(channel) {
    if ([...ALLOWED_SEND_CHANNELS, ...ALLOWED_ON_CHANNELS].includes(channel)) {
      ipcRenderer.removeAllListeners(channel);
    }
  },

  // External plugin RPC (#306 D1): `plugins.rpc` / `plugins.rpcSend` are the
  // only path an external plugin's session may use — the app document's channel
  // allowlist holds bundled channels and nothing else. Default renderer code
  // (PluginSession) calls these names, so they are exposed here rather than
  // reached through the Angular ElectronService.
  pluginRpc(request) {
    if (ALLOWED_INVOKE_CHANNELS.includes('plugins.rpc')) {
      return ipcRenderer.invoke('plugins.rpc', request);
    }
    return Promise.reject(new Error("Invoke channel 'plugins.rpc' is not allowed"));
  },

  pluginRpcSend(request) {
    if (ALLOWED_SEND_CHANNELS.includes('plugins.rpcSend')) {
      ipcRenderer.send('plugins.rpcSend', request);
    }
  },
});
