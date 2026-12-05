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
 * RDP has no *exec-capable* connector — and it has two very different display
 * paths, both of them GUI transports:
 *
 *   Windows      -> `mstsc` (launchMSTSC below), the OS client
 *   Linux/macOS  -> the embedded IronRDP client, fed by rdp.proxy.js
 *                   (TCP/TLS -> local WebSocket bridge, see createRoutes)
 *
 * So `createConnector()` (which the runtime treats as "an object with exec /
 * execSudo") is intentionally refused; a desktop session is not a shell.
 * If remote-desktop profiles should become first-class runtime citizens, the
 * plugin contract needs a separate `createDesktop(ctx)` capability rather than
 * stretching `createConnector`.
 */
function createConnector(_ctx) {
  return () => {
    throw new Error(
      'RDP_REMOTE_DESKTOP has no exec-capable connector: Windows drives mstsc, ' +
        'Linux/macOS run the embedded IronRDP client over the local WebSocket proxy. ' +
        'Both are display-only transports.',
    );
  };
}

function createRoutes(context) {
  const { ipcMain, logger, sessionRegistry } = context;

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
    const args = [`/v:${hostname}`];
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

    const proxy = await startProxy(logger, { host, port: targetPort }, id);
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

/** Deprecated alias for the current pluginHost path. */
function register(context) {
  return createRoutes(context);
}

module.exports = { id: ID, profileTypes: PROFILE_TYPES, createConnector, createRoutes, register };
