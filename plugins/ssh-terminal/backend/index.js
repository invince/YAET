/**
 * SSH Terminal Plugin — backend entry (final shape).
 *
 * Contract (2027 structure doc, Phase 2):
 *
 *   module.exports = {
 *     id: 'ssh-terminal',
 *     profileTypes: ['SSH_TERMINAL'],
 *     createConnector(ctx) -> (log, config) => session,   // capability
 *     createRoutes(ctx)    -> registers IPC handlers,     // transport
 *   }
 *
 * `createConnector` is what the host / headless bootstrap registers into
 * `runtime/connectors/registry`, so MCP, ACP, CLI and the built-in AI build SSH
 * sessions without requiring this file. `createRoutes` only makes sense inside
 * the Electron host, where IPC channels are turned into runtime calls.
 *
 * `register(ctx)` is kept as a one-line alias for the current pluginHost call
 * path; remove it once every plugin has moved to createRoutes.
 */
const { SshTerminalSession } = require('./ssh.connector');

const ID = 'ssh-terminal';
const PROFILE_TYPES = ['SSH_TERMINAL'];

/**
 * Capability: how to build an SSH session. No Electron, no IPC.
 *
 * Stateful runtime services are injected by the composition root, not required
 * from `runtime/services/**` (2027 layering rule; GitHub #271 / #272):
 *   - proxyTunnel       — SOCKS/HTTP CONNECT tunnelling (ProxyService)
 *   - knownHostsService — the pinned host-key store (KnownHostsService)
 * Each accepts an instance or a `(log) => instance` factory.
 */
function sessionOpts(ctx) {
  return {
    proxyTunnel: (ctx && ctx.proxyTunnel) || null,
    knownHostsService: (ctx && ctx.knownHostsService) || null,
  };
}

function createConnector(ctx) {
  const opts = sessionOpts(ctx);
  return (log, config) => new SshTerminalSession(log, config, opts);
}

function resolveMaybe(value) {
  return typeof value === 'function' ? value() : value;
}

/** Transport: the IPC channels behind an SSH tab. */
function createRoutes(context) {
  const { ipcMain, logger } = context;
  const api = resolveMaybe(context.runtimeAPI);
  const terminalMap = context.terminalMap;
  const opts = sessionOpts(context);

  // runtime.getConnector(profileId) needs the same factory the headless
  // bootstrap registers in runtime/connectors/registry.
  if (api && typeof api.registerConnector === 'function') {
    api.registerConnector('SSH_TERMINAL', (log, config) => new SshTerminalSession(log, config, opts));
  }

  // Sessions are built through the runtime, not by `new`-ing the connector here.
  const newSession = () => {
    if (api && typeof api.createConnector === 'function') return api.createConnector('SSH_TERMINAL', logger);
    return new SshTerminalSession(logger, null, opts);
  };

  ipcMain.on('session.open.terminal.ssh', async (event, data) => {
    const session = newSession();

    session.on('output', ({ data: output }) => {
      event.sender.send('terminal.output', { id: data.id, data: output });
    });

    session.on('error', ({ error, code }) => {
      event.sender.send('error', { category: 'ssh', id: data.id, error, code });
    });

    session.on('disconnect', ({ error }) => {
      event.sender.send('session.disconnect.terminal.ssh', { id: data.id, error: !!error });
    });

    try {
      let proxy = null;
      if (data.proxyId && context.proxyService) {
        const proxies = resolveMaybe(context.proxyService);
        if (proxies && proxies.proxies) {
          proxy = proxies.proxies.find(p => p.id === data.proxyId);
        }
      }

      const secretRepo = resolveMaybe(context.secretService);

      // #311: the pinned keys are verified synchronously inside the child, so the
      // snapshot has to be fresh at connect time - the store may have changed
      // since the plugin started (a key was approved, or another process wrote
      // known_hosts). `refresh` is a no-op for an in-process service.
      const knownHosts = resolveMaybe(context.knownHostsService);
      if (knownHosts && typeof knownHosts.refresh === 'function') {
        await knownHosts.refresh();
      }

      await session.connect({
        ...data.config,
        proxy,
        secretRepo,
        id: data.id,
        initPath: data.initPath,
        initCmd: data.initCmd,
        jumper: data.jumper,
        trustOnce: data.trustOnce,
        rows: data.rows ?? terminalMap?.get(data.id)?.rows,
        cols: data.cols ?? terminalMap?.get(data.id)?.cols,
      });

      const registry = resolveMaybe(context.sessionRegistry);
      if (registry) registry.register(data.id, 'ssh', 'user', session);

      // Also register in terminalMap for shared terminalHandler.js (resize/input)
      if (terminalMap) {
        // terminalHandler.js queues a resize that arrives before the session
        // exists as a bare {cols, rows} placeholder. It has no resize()
        // function, so it would be silently dropped when we overwrite the
        // entry here — and since xterm only fires onResize when its geometry
        // CHANGES, the pty would stay stuck at 80x24 forever.
        const queued = terminalMap.get(data.id);
        const pendingCols = queued && typeof queued === 'object' && typeof queued.resize !== 'function'
          ? queued.cols : undefined;
        const pendingRows = queued && typeof queued === 'object' && typeof queued.resize !== 'function'
          ? queued.rows : undefined;

        terminalMap.set(data.id, {
          type: 'ssh',
          process: session.conn,
          stream: session.stream,
          callback: (input) => session.write(input),
          resize: (cols, rows) => session.stream?.setWindow(rows, cols, null, null),
          close: () => { try { session.close(); } catch { /* ignore */ } },
        });

        if (pendingCols > 0 && pendingRows > 0 && pendingCols !== data.cols) {
          logger.info(`[ssh-terminal] applying queued resize for ${data.id}: cols=${pendingCols} rows=${pendingRows}`);
          session.resize(pendingCols, pendingRows);
        }
      }
    } catch (error) {
      // A3: host-key failures don't close the tab — the renderer shows the
      // fingerprint approval modal and retries (save / once) or aborts.
      if (error && (error.code === 'HOST_KEY_UNKNOWN' || error.code === 'HOST_KEY_CHANGED') && error.details) {
        event.sender.send('ssh.hostkey.prompt', { id: data.id, ...error.details });
        return;
      }
      event.sender.send('error', {
        category: 'ssh',
        id: data.id,
        error: error.message,
        code: error.code,
      });
    }
  });

  // Live resource metrics for the bottom bar. Reuses the tab's existing SSH
  // connection (see SshTerminalSession.getSystemMetrics) — no reconnect.
  ipcMain.handle('session.metrics.ssh', async (_event, data) => {
    const registry = resolveMaybe(context.sessionRegistry);
    const entry = registry && data && data.id ? registry.get(data.id) : null;
    const session = entry ? entry.session : null;
    if (!session || typeof session.getSystemMetrics !== 'function') {
      return { ok: false, error: 'session not available' };
    }
    try {
      const metrics = await session.getSystemMetrics();
      if (!metrics || (metrics.cpu == null && metrics.mem == null && metrics.disk == null)) {
        return { ok: false, error: 'metrics unavailable' };
      }
      return { ok: true, metrics };
    } catch (error) {
      return { ok: false, error: error && error.message ? error.message : 'metrics failed' };
    }
  });

  ipcMain.on('session.close.terminal.ssh', (event, data) => {
    const registry = resolveMaybe(context.sessionRegistry);
    const entry = registry ? registry.get(data.id) : null;
    const session = entry ? entry.session : null;
    if (session) session.close();
    if (registry) registry.unregister(data.id);
    if (terminalMap) terminalMap.delete(data.id);
  });

  logger.info('[ssh-terminal] routes registered');
}

module.exports = { id: ID, profileTypes: PROFILE_TYPES, createConnector, createRoutes };
