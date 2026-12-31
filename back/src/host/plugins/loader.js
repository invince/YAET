/**
 * Plugin connector bootstrap.
 *
 * This is the only place allowed to know that plugins exist: it discovers the
 * plugins and hands the runtime a lazy surface. Since #317 nothing is required
 * from a plugin backend here - the backend runs in its own process (see
 * https://github.com/invince/YAET/wiki/plugin-development) and is forked on first use, exactly like the GUI
 * path. `PluginManager` owns that; this module only composes it for headless
 * entries (CLI/MCP/ACP).
 *
 * The connector registry is filled with lazy proxies: `createConnector(type)`
 * returns immediately, and the first method call forks the owning plugin and
 * forwards to the real connector it registers.
 *
 * Lives in host/ on purpose: the runtime and the adapters must stay plugin
 * agnostic, and host/ is the composition root.
 */
const fs = require('fs');
const path = require('path');
const { registerLazyConnector, listConnectors } = require('../../runtime/connectors/registry');
const { ProxyService } = require('../../runtime/services/proxyService');
const { KnownHostsService } = require('../../runtime/services/knownHostsService');
const { PluginManager } = require('../../runtime/core/pluginHost');

const DEFAULT_PLUGINS_DIR = path.join(__dirname, '..', '..', '..', '..', 'plugins');

function backendEntry(pluginDir) {
  return path.join(pluginDir, 'backend', 'index.js');
}

function discover(pluginsDir) {
  let entries = [];
  try {
    entries = fs.readdirSync(pluginsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory())
    .map((e) => ({ id: e.name, entry: backendEntry(path.join(pluginsDir, e.name)) }))
    .filter((p) => fs.existsSync(p.entry));
}

const SILENT_LOG = { info() {}, warn() {}, error() {}, debug() {} };

/**
 * Composition root defaults: hand every plugin the stateful runtime services it
 * needs. Connectors must not `require` runtime/services/** (2027 layering rule;
 * GitHub #271 / #272 / #273), so the host injects them instead.
 *
 * Both stay lazy factories — no instance (and no known_hosts read) happens until
 * a session actually dials. An explicit ctx value always wins (the Electron host
 * supplies its own).
 *
 * @param {object} ctx
 * @returns {object} ctx with proxyTunnel + knownHostsService guaranteed
 */
function withInjectedServices(ctx) {
  const out = { ...ctx };
  if (!out.proxyTunnel) out.proxyTunnel = (log) => new ProxyService(log || ctx.logger);
  if (!out.knownHostsService) out.knownHostsService = (log) => new KnownHostsService(log || ctx.logger);
  return out;
}

/**
 * @param {object} [options]
 * @param {string} [options.pluginsDir] override for tests
 * @param {string} [options.externalDir] override the user plugin directory
 * @param {object} [options.ctx] context handed to the plugin runtime
 *        (runtime, logger, ipcMain, sessionRegistry, secretService, proxyService, …)
 * @param {boolean} [options.routes] install IPC placeholders (default: only if ctx.ipcMain exists)
 * @returns {{registered: string[], routes: string[], skipped: string[], pluginManager: PluginManager}}
 */
function bootstrapPlugins(options = {}) {
  const pluginsDir = options.pluginsDir || DEFAULT_PLUGINS_DIR;
  const ctx = withInjectedServices(options.ctx || {});
  const logger = ctx.logger || SILENT_LOG;
  const ipc = ctx.ipcMain || null;
  const withRoutes = options.routes !== undefined ? options.routes : Boolean(ipc);

  const pm = new PluginManager(path.join(pluginsDir, '..', 'back'), logger, {
    ipc: withRoutes ? ipc : null,
    bundledDir: pluginsDir,
    ...(options.externalDir ? { externalDir: options.externalDir } : {}),
  });
  pm.discover();
  // Process runtime (the default): prepares lazy connectors and IPC
  // placeholders, forks nothing.
  pm.loadAll(ctx);

  const registered = [];
  const routes = [];
  const skipped = [];
  for (const [id, plugin] of pm.plugins) {
    if (!plugin.manifest.enabled) {
      skipped.push(`${id} (disabled)`);
      continue;
    }
    const type = plugin.manifest.profileType;
    if (!type) {
      skipped.push(`${id} (no profileType declared)`);
      continue;
    }
    // loadAll already reserved it; registering here too keeps the list honest
    // when an earlier bootstrap in the same process owned the type.
    registerLazyConnector(type, () => pm._ensureStarted(id));
    registered.push(type);
    if (withRoutes && plugin.manifest.ipc) routes.push(id);
  }

  return { registered, routes, skipped, pluginManager: pm };
}

module.exports = { bootstrapPlugins, discover, DEFAULT_PLUGINS_DIR, listConnectors };
