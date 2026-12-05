/**
 * Plugin connector bootstrap.
 *
 * This is the only place allowed to know that plugins exist: it reads each
 * `plugins/<name>/backend/index.js` and turns the module's `createConnector(ctx)`
 * into a factory in `runtime/connectors/registry`. Everything downstream
 * (session tools, ACP/MCP adapters, CLI commands) then creates sessions through
 * the registry, never by requiring a plugin.
 *
 * Two module shapes are supported while the plugins migrate:
 *
 *   final   module.exports = { id, profileTypes: ['SSH_TERMINAL'], createConnector(ctx), createRoutes?(ctx) }
 *   desktop module.exports = { id, profileTypes: ['VNC_REMOTE_DESKTOP'], createDesktop(ctx), createRoutes?(ctx) }
 *   legacy  module.exports = { register(ctx) }        // the Electron pluginHost path
 *
 * A module that exports `createConnector` is registered here; `createRoutes` is
 * invoked only when a `ctx.ipcMain` is supplied (GUI host). Headless entries
 * pass no ipcMain, so only the connector factory is wired.
 *
 * Lives in host/ on purpose: the runtime and the adapters must stay plugin
 * agnostic, and host/ is the composition root.
 */
const fs = require('fs');
const path = require('path');
const { registerConnector, registerDesktop, listConnectors } = require('../../runtime/connectors/registry');
const { ProxyService } = require('../../runtime/services/proxyService');
const { KnownHostsService } = require('../../runtime/services/knownHostsService');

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
 * @param {object} [options.ctx] context handed to createConnector/createRoutes
 *        (runtime, logger, ipcMain, sessionRegistry, secretService, proxyService, …)
 * @param {boolean} [options.routes] also invoke createRoutes (default: only if ctx.ipcMain exists)
 * @returns {{registered: string[], routes: string[], skipped: string[]}}
 */
function bootstrapPlugins(options = {}) {
  const pluginsDir = options.pluginsDir || DEFAULT_PLUGINS_DIR;
  const ctx = withInjectedServices(options.ctx || {});
  const withRoutes = options.routes !== undefined ? options.routes : Boolean(ctx.ipcMain);
  const registered = [];
  const routes = [];
  const skipped = [];

  for (const plugin of discover(pluginsDir)) {
    let mod;
    try {
      mod = require(plugin.entry);
    } catch (err) {
      skipped.push(`${plugin.id} (load failed: ${err.message})`);
      continue;
    }

    if (typeof mod.createDesktop === 'function') {
      const factory = mod.createDesktop(ctx);
      const types = Array.isArray(mod.profileTypes) ? mod.profileTypes : [];
      if (typeof factory !== 'function' || types.length === 0) {
        skipped.push(`${plugin.id} (bad createDesktop)`);
        continue;
      }
      for (const type of types) registerDesktop(type, factory);
      registered.push(...types.map((t) => `${t} (desktop)`));
    } else if (typeof mod.createConnector === 'function') {
      const factory = mod.createConnector(ctx);
      const types = Array.isArray(mod.profileTypes) ? mod.profileTypes : [];
      if (typeof factory !== 'function') {
        skipped.push(`${plugin.id} (createConnector did not return a factory)`);
        continue;
      }
      if (types.length === 0) {
        skipped.push(`${plugin.id} (no profileTypes declared)`);
        continue;
      }
      for (const type of types) registerConnector(type, factory);
      registered.push(...types);
    } else {
      skipped.push(`${plugin.id} (no capability: declare createConnector(ctx) or createDesktop(ctx))`);
      continue;
    }


    if (withRoutes && typeof mod.createRoutes === 'function') {
      mod.createRoutes(ctx);
      routes.push(mod.id || plugin.id);
    }
  }

  return { registered, routes, skipped };
}

module.exports = { bootstrapPlugins, discover, DEFAULT_PLUGINS_DIR, listConnectors };
