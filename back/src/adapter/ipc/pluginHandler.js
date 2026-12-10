const path = require('path');
const os = require('os');
const fs = require('fs');
const { PluginManager } = require('../../runtime/core/pluginHost');
const { getAppConfigPath } = require('../../runtime/services/envConfig');

let pluginManager = null;
let initialized = false;

// Example external plugins ship with the app under ext-plugins-example/ (they
// are "sources", not auto-discovered). Install = copy a subdir into
// ~/.yaet/plugins/<id>/. Only ids found in that source dir are ever allowed, so
// path traversal / arbitrary-copy is impossible.
function getExamplesDir() {
  // pluginManager.appRoot == <repo>/back ; examples live one level up.
  return path.join(pluginManager.appRoot, '..', 'ext-plugins-example');
}

function discoverExamples() {
  const srcDir = getExamplesDir();
  if (!fs.existsSync(srcDir)) return [];
  const out = [];
  for (const name of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (!name.isDirectory()) continue;
    if (name.name.startsWith('.')) continue;
    const manifestPath = path.join(srcDir, name.name, 'manifest.json');
    if (!fs.existsSync(manifestPath)) continue;
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
      if (!manifest.id) continue;
      out.push({
        id: manifest.id,
        name: manifest.name || name.name,
        version: manifest.version || '',
        description: manifest.description || '',
        category: manifest.category || '',
        profileType: manifest.profileType || '',
        icon: manifest.icon || 'extension',
        installed: fs.existsSync(path.join(pluginManager.externalDir, manifest.id)),
      });
    } catch {
      // skip malformed manifest
    }
  }
  return out;
}

/**
 * Recursively copy a plugin directory.
 *
 * `fs.cpSync` is not asar-aware: in a packaged build the source lives inside
 * app.asar and cpSync's internal syscalls see no such directory (ENOENT from
 * Electron's asar layer), so installing the example plugins failed with
 * "3 plugins failed to install". readdirSync/readFileSync/writeFileSync ARE
 * asar-aware, so walk the tree ourselves.
 */
function copyDirRecursive(src, dest) {
  const stat = fs.lstatSync(src);
  if (stat.isSymbolicLink()) {
    fs.symlinkSync(fs.readlinkSync(src), dest);
    return;
  }
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const name of fs.readdirSync(src)) {
      copyDirRecursive(path.join(src, name), path.join(dest, name));
    }
    return;
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, fs.readFileSync(src));
  try { fs.chmodSync(dest, stat.mode); } catch { /* mode is best-effort */ }
}

function readMergedManifest() {
    const bundledPath = path.join(__dirname, '..', '..', '..', '..', 'plugins', 'generated-plugin-manifest.json');
    const externalPath = path.join(getAppConfigPath(), 'plugins', 'generated-plugin-manifest.json');
  const manifestPath = fs.existsSync(externalPath) ? externalPath : bundledPath;
  if (!fs.existsSync(manifestPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
  } catch {
    return null;
  }
}

function initPluginHandler(log, platform, options = {}) {
  if (initialized) return pluginManager;
  initialized = true;

  const { ipcMain } = require('electron');
  pluginManager = new PluginManager(path.resolve(__dirname, '../../..'), log, { ipc: ipcMain });
  Object.assign(pluginManager, { utilityProcess: options.utilityProcess || null, shell: require('electron').shell, getWebContents: options.getWebContents || (() => null) });
  pluginManager.platform = platform || null;
  pluginManager.discover();
  pluginManager.writeMergedManifest();

  ipcMain.handle('plugins.list', () => pluginManager.getPluginList());

  ipcMain.handle('plugins.getMergedManifest', () => readMergedManifest());

  // The sandboxed preload has no fs, so it asks synchronously, before the first
  // navigation, which channels the *bundled* plugins need in the app document.
  //
  // Bundled only, on purpose: external plugin code never runs in the app
  // document any more (#289 step 2) — it runs in a `yaet-plugin://` frame and
  // reaches main through `plugins.rpc`. Handing their channels to the app
  // document would re-open the hole that refactor closed. Bundled plugins are
  // app-shipped code, so their channels are app channels.
  //
  // Removing the union *entirely* (also in #289 step 2) silently cut the legs
  // off every bundled plugin UI: `session.open.terminal.ssh` was no longer
  // sendable, so the SSH tab opened, mounted xterm, and stayed black (#284).
  ipcMain.on('plugins.getMergedManifestSync', (event) => {
    event.returnValue = pluginManager
      ? pluginManager.bundledIpcChannels()
      : { send: [], invoke: [], on: [] };
  });

  // P0-S3: sandboxed preload has no fs, so it fetches the plugin channel
  // allowlist synchronously at load time. initPluginHandler always runs (and
  // writeMergedManifest completes) before any renderer navigation commits,
  // so the file is fresh here; read from disk on every call to stay correct
  // across enable/disable hot-reloads.

  ipcMain.handle('plugins.reloadExternal', () => {
    pluginManager.reloadExternal();
  });

  ipcMain.handle('plugins.getExternalDir', () => {
    return path.join(getAppConfigPath(), 'plugins');
  });

  // ── Enable / Disable an external plugin ──────────────────────────────────
  // Enabling writes ~/.yaet/plugins/enabled.json + stores the manifest hash,
  // then hot-reloads so the plugin is usable immediately (no app restart).
  //
  // NB: _computeManifestHash hashes the whole manifest INCLUDING the `enabled`
  // field, but _scanDirectory rewrites manifest.enabled from _enabledList before
  // verifying integrity. So the hash stored at enable time must be computed from
  // an enabled=true manifest (matching what the next reload will verify against),
  // otherwise reload reports "manifest hash mismatch" and silently drops the
  // plugin from the list.
  ipcMain.handle('plugins.enable', (event, pluginId) => {
    const id = String(pluginId || '');
    const plugin = pluginManager.plugins.get(id);
    if (!plugin) {
      log.warn(`[PluginHandler] enable: unknown plugin id: ${id}`);
      return { ok: false, reason: 'unknown-plugin' };
    }
    if (plugin.source !== 'external') {
      // Bundled plugins are always on; nothing to enable.
      return { ok: false, reason: 'not-external' };
    }
    const manifestForHash = { ...plugin.manifest, enabled: true };
    pluginManager.enablePlugin(id, manifestForHash);
    // Pin the frontend code at the moment trust is granted: enabling a plugin is
    // what lets its code run in the renderer with the app's IPC bridge.
    const codePath = path.join(getAppConfigPath(), 'plugins', id, 'frontend', 'index.js');
    if (fs.existsSync(codePath)) {
      const hash = PluginManager.hashCode(fs.readFileSync(codePath, 'utf-8'));
      pluginManager.setCodeHash(id, hash);
      log.info(`[PluginHandler] Pinned frontend code for "${id}": ${hash.slice(0, 12)}…`);
    } else {
      log.warn(`[PluginHandler] Enabled "${id}" but found no frontend code to pin`);
    }
    pluginManager.reloadExternal();
    log.info(`[PluginHandler] Enabled external plugin: ${id}`);
    return { ok: true };
  });

  ipcMain.handle('plugins.disable', (event, pluginId) => {
    const id = String(pluginId || '');
    const plugin = pluginManager.plugins.get(id);
    if (!plugin) {
      return { ok: false, reason: 'unknown-plugin' };
    }
    if (plugin.source !== 'external') {
      return { ok: false, reason: 'not-external' };
    }
    pluginManager.disablePlugin(id);
    pluginManager.reloadExternal();
    log.info(`[PluginHandler] Disabled external plugin: ${id}`);
    return { ok: true };
  });

  // ── Install example plugins (from ext-plugins-example/) ──────────────────
  // Lists which examples ship with the app and whether each is already
  // installed in ~/.yaet/plugins/.
  ipcMain.handle('plugins.listExamples', () => discoverExamples());

  // Copy the chosen example subdirs into ~/.yaet/plugins/<id>/. Does NOT enable
  // them (external plugins stay disabled until the user hits Enable) — this is
  // intentional and matches the conservative P0-S4 security posture.
  ipcMain.handle('plugins.installExamples', (event, ids) => {
    const wanted = Array.isArray(ids) ? ids.map(String) : [];
    const examples = discoverExamples();
    const byId = new Map(examples.map(e => [e.id, e]));
    const srcDir = getExamplesDir();
    fs.mkdirSync(pluginManager.externalDir, { recursive: true });

    const installed = [];
    for (const id of wanted) {
      const ex = byId.get(id);
      if (!ex) {
        log.warn(`[PluginHandler] installExamples: not an example id, rejected: ${id}`);
        continue; // only ids from the shipped example dir are ever accepted
      }
      const src = path.join(srcDir, id);
      const dest = path.join(pluginManager.externalDir, id);
      if (fs.existsSync(dest)) {
        log.info(`[PluginHandler] installExamples: already installed, skip: ${id}`);
        installed.push({ id, ok: true, alreadyInstalled: true });
        continue;
      }
      try {
        copyDirRecursive(src, dest);
        log.info(`[PluginHandler] Installed example plugin: ${id}`);
        installed.push({ id, ok: true });
      } catch (err) {
        log.error(`[PluginHandler] Failed to install ${id}: ${err.message}`);
        installed.push({ id, ok: false, error: err.message });
      }
    }
    // Refresh discovery so newly copied plugins show up in the Settings list.
    pluginManager.reloadExternal();
    return { installed };
  });

  ipcMain.handle('plugins.readFrontend', (event, pluginId) => {
    // P0-S7: pluginId=../../.. used to read arbitrary files (then executed
    // via executePluginCode). Validate against discovered IDs + charset +
    // resolved-path containment — all three, belt and suspenders.
    const id = String(pluginId || '');
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
      log.warn(`Rejected suspicious plugin id: ${id}`);
      return null;
    }
    const known = new Set((pluginManager.getPluginList() || []).map(p => p && p.id));
    if (!known.has(id)) {
      log.warn(`Rejected unknown plugin id: ${id}`);
      return null;
    }
    const baseDir = path.resolve(getAppConfigPath(), 'plugins');
    const filePath = path.resolve(baseDir, id, 'frontend', 'index.js');
    if (filePath !== path.join(baseDir, id, 'frontend', 'index.js') || !filePath.startsWith(baseDir + path.sep)) {
      log.warn(`Rejected escaping plugin path: ${id}`);
      return null;
    }
    if (!fs.existsSync(filePath)) return null;
    const code = fs.readFileSync(filePath, 'utf-8');
    const verdict = pluginManager.verifyFrontendCode(id, code);
    if (verdict.ok) return code;
    if (verdict.reason === 'mismatch') {
      log.error(
        `[PluginHandler] Refused to serve tampered frontend for "${id}" `
        + `(pinned ${String(verdict.expected).slice(0, 12)}…, on disk ${String(verdict.actual).slice(0, 12)}…). `
        + 'Disable and re-enable the plugin to accept the current code.',
      );
      return null;
    }
    // Enabled before hashes were pinned: trust on first read, then hold the line.
    pluginManager.setCodeHash(id, PluginManager.hashCode(code));
    log.warn(`[PluginHandler] No pinned hash for "${id}" — pinned on first read (unverified).`);
    return code;
  });

  return pluginManager;
}

module.exports = { initPluginHandler, copyDirRecursive };
