/**
 * IPC adapter for the SSH tunnel manager (A1).
 *
 * Channels (all allow-listed in preload.js CORE_*_CHANNELS):
 * - invoke 'tunnels.list'     → TunnelService.list()
 * - invoke 'tunnels.start'     { tunnelId } → snapshot (throws on error)
 * - invoke 'tunnels.stop'      { tunnelId } → boolean
 * - invoke 'tunnels.stop-all'  → void
 * - on     'tunnels.status-changed' → full snapshot list on every transition
 *
 * Inbound-connection approval is not handled here: TunnelService asks the
 * shared runtime approval queue, and the renderer resolves it over the same
 * policy.approval-* channels as every other approval.
 *
 * Only IDs cross the boundary — the tunnel itself is re-read server-side
 * from the encrypted tunnels file (RuntimeAPI.resolveTunnel).
 */
const { app, ipcMain } = require('electron');
const { TunnelService } = require('../../runtime/services/tunnelService');

let service = null;

function getService(log, runtime) {
  if (!service) {
    service = new TunnelService(log, {
      runtime,
      approvalQueue: runtime && runtime.approvalQueue,
      grantTtlMs: runtime?.policyStore?.getDefaults?.().grantTtlMs,
    });
  }
  return service;
}

function initTunnelsIpcHandler(log, runtime, mainWindow) {
  const tunnels = getService(log, runtime);

  const broadcast = (list) => {
    try {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('tunnels.status-changed', list);
      }
    } catch (err) {
      log.warn(`tunnels.status-changed broadcast failed: ${err.message}`);
    }
  };
  tunnels.broadcast = broadcast;

  ipcMain.handle('tunnels.list', async () => {
    return tunnels.list();
  });

  ipcMain.handle('tunnels.start', async (event, data) => {
    if (!data || !data.tunnelId) {
      throw new Error('tunnels.start requires { tunnelId }');
    }
    return tunnels.start(data.tunnelId);
  });

  ipcMain.handle('tunnels.stop', async (event, data) => {
    if (!data || !data.tunnelId) {
      throw new Error('tunnels.stop requires { tunnelId }');
    }
    return tunnels.stop(data.tunnelId);
  });

  ipcMain.handle('tunnels.stop-all', async () => {
    await tunnels.stopAll();
    return true;
  });

  // Never leave listeners/ssh connections behind on quit (same pattern as
  // customSession's will-quit cleanup).
  app.on('will-quit', () => {
    try {
      // stopAll is async; will-quit cannot wait — tear down synchronously.
      for (const entry of tunnels.tunnels.values()) {
        entry.stoppedByUser = true;
        if (entry.reconnectTimer) clearTimeout(entry.reconnectTimer);
        tunnels._teardown(entry, false);
      }
    } catch (err) {
      log.warn(`tunnel will-quit cleanup failed: ${err.message}`);
    }
  });

  return tunnels;
}

module.exports = { initTunnelsIpcHandler, getService };
