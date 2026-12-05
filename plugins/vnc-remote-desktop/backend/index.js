const { VncDesktop } = require('./vnc.connector');

const sessionSenders = new Map();

const ID = 'vnc-remote-desktop';
const PROFILE_TYPES = ['VNC_REMOTE_DESKTOP'];

/**
 * VNC has no exec-capable connector either. `VncDesktop` is a local
 * WebSocket <-> TCP relay that feeds the noVNC client in the renderer
 * (`connect()` + `connected`/`disconnected` events, no exec/execSudo), so it is
 * a display transport like RDP, not a shell.
 *
 * The factory is registered anyway so `runtime.createConnector(...)` fails with
 * this explanation instead of a generic "unsupported profile type"; if desktop
 * sessions should ever be agent-drivable, the plugin contract needs the
 * separate `createDesktop(ctx)` capability mentioned in the RDP plugin.
 */
function createConnector(_ctx) {
  return () => {
    throw new Error(
      'VNC_REMOTE_DESKTOP has no exec-capable connector: the backend runs a local ' +
        'WebSocket <-> TCP relay for the noVNC client. Display-only transport.',
    );
  };
}

function createRoutes(context) {
  const { ipcMain, logger, sessionRegistry, runtimeAPI } = context;

  const api = typeof runtimeAPI === 'function' ? runtimeAPI() : runtimeAPI;
  if (api) {
    api.registerConnector('VNC_REMOTE_DESKTOP', (log, config) => {
      return new VncDesktop(log, config);
    });
    api.registerConfigResolver('VNC_REMOTE_DESKTOP', (connProfile) => {
      return {
        host: connProfile.host,
        port: connProfile.port || 5900,
      };
    });
  }

  ipcMain.handle('session.open.rd.vnc', async (event, { id, host, port }) => {
    sessionSenders.set(id, event.sender);
    const desktop = new VncDesktop(logger, { host, port });

    desktop.on('connected', () => {
      const sender = sessionSenders.get(id);
      if (sender) sender.send('session.connect.rd.vnc', { id });
    });

    desktop.on('disconnected', () => {
      const sender = sessionSenders.get(id);
      if (sender) sender.send('session.disconnect.rd.vnc', { id });
    });

    desktop.on('error', (error) => {
      const sender = sessionSenders.get(id);
      if (sender) sender.send('error', { category: 'vnc', id, error });
    });

    const { proxyPort } = await desktop.connect();
    const registry = typeof sessionRegistry === 'function'
      ? sessionRegistry() : sessionRegistry;
    if (registry) registry.register(id, 'vnc', 'user', desktop);
    return proxyPort;
  });

  ipcMain.on('session.disconnect.rd.vnc', (event, { id }) => {
    const registry = typeof sessionRegistry === 'function'
      ? sessionRegistry() : sessionRegistry;
    const entry = registry ? registry.get(id) : null;
    const desktop = entry ? entry.session : null;
    if (desktop) desktop.disconnect();
    if (registry) registry.unregister(id);
    sessionSenders.delete(id);
  });

  logger.info('[vnc-remote-desktop] Plugin registered');
}

/** Deprecated alias for the current pluginHost path. */
function register(context) {
  return createRoutes(context);
}

module.exports = { id: ID, profileTypes: PROFILE_TYPES, createConnector, createRoutes, register };
