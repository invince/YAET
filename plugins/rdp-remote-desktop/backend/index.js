const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const { startProxy } = require('./rdp.proxy');

function isValidHostname(hostname) {
  return typeof hostname === 'string' &&
    hostname.length > 0 &&
    hostname.length <= 253 &&
    /^[a-zA-Z0-9.\-_:]+$/.test(hostname);
}

const ID = 'rdp-remote-desktop';
const PROFILE_TYPES = ['RDP_REMOTE_DESKTOP'];

/**
 * RDP is a desktop with two platform-specific display paths, both driven by
 * IPC rather than by a runtime factory:
 *
 *   Windows      -> `mstsc` (launchMSTSC below)
 *   Linux/macOS  -> embedded IronRDP client fed by rdp.proxy.js
 *                   (TCP/TLS -> local WebSocket bridge)
 *
 * No `createConnector` (a desktop is not a shell) and no `createDesktop`
 * factory either, because neither path can be constructed from (log, config)
 * alone — the session is bound to a renderer channel. `createRoutes` owns it.
 */

function createRoutes(context) {
  const { ipcMain, logger, sessionRegistry } = context;

  // The plugin child runs under the Node permission model and cannot write
  // ~/.yaet, so certificate pins go through main's rdpKnownHosts capability
  // (works with both the process-runtime proxy and the in-process factory).
  function resolvePinStore() {
    const raw = context.rdpKnownHostsService;
    if (!raw) return null;
    const svc = typeof raw === 'function' ? raw(logger) : raw;
    if (!svc || typeof svc.getPin !== 'function' || typeof svc.setPin !== 'function') return null;
    return svc;
  }

  const getRegistry = () => (typeof sessionRegistry === 'function' ? sessionRegistry() : sessionRegistry);
  const proxies = new Map();

  // Windows keeps using the built-in mstsc launcher.
  ipcMain.on('session.open.rd.rdp', (event, { hostname, options }) => {
    if (process.platform !== 'win32') {
      logger.warn('[rdp-remote-desktop] mstsc is Windows-only, use the embedded IronRDP session');
      return;
    }
    launchMSTSC(hostname, options);
  });

  function launchMSTSC(hostname, options = {}) {
    if (!isValidHostname(hostname)) {
      logger.error(`Invalid hostname rejected: ${hostname}`);
      return;
    }
    logger.info('Starting mstsc...');
    // /v:host:port — mstsc ignores the RDP port dropdown; a non-default port
    // has to be part of the address or it dials 3389.
    const port = Number(options.port) || 3389;
    const address = port === 3389 ? hostname : `${hostname}:${port}`;
    const args = [`/v:${address}`];
    if (options.fullscreen) args.push('/f');
    if (options.admin) args.push('/admin');

    const child = spawn('mstsc', args, {
      stdio: 'ignore',
      shell: false,
    });
    child.on('error', (error) => {
      logger.error(`Error launching MSTSC: ${error.message}`);
    });
  }

  // Non-Windows platforms embed IronRDP (WASM) and need a WS -> TCP proxy.
  ipcMain.handle('session.open.rd.rdp.wasm', async (event, { id, host, port }) => {
    if (!isValidHostname(host)) {
      throw new Error(`Invalid hostname: ${host}`);
    }
    const targetPort = Number(port) || 3389;

    await stopProxy(id);

    const pinStore = resolvePinStore();
    const proxy = await startProxy(logger, { host, port: targetPort }, id, { pinStore });
    const emitter = new EventEmitter();
    emitter.disconnect = () => stopProxy(id);
    emitter.isAlive = () => proxies.has(id);
    proxies.set(id, { proxy, emitter });
    const registry = getRegistry();
    if (registry) {
      registry.register(id, 'rdp', 'user', emitter);
    }
    return proxy.port;
  });

  ipcMain.on('session.disconnect.rd.rdp', (event, { id }) => {
    stopProxy(id).catch((e) => logger.debug(`[rdp-remote-desktop] disconnect error: ${e.message}`));
  });

  async function stopProxy(id) {
    const entry = proxies.get(id);
    if (entry) {
      proxies.delete(id);
      entry.emitter.emit('disconnect');
      try {
        await entry.proxy.close();
      } catch (e) {
        logger.debug(`[rdp-remote-desktop] proxy close error: ${e.message}`);
      }
    }
    const registry = getRegistry();
    if (registry) registry.unregister(id);
  }

  logger.info('[rdp-remote-desktop] Plugin registered');
}

module.exports = { id: ID, profileTypes: PROFILE_TYPES, createRoutes };
