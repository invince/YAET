const { autoUpdater } = require('electron-updater');
const { dialog, ipcMain, BrowserWindow } = require("electron");
const { getProxyUrl } = require("../../host/electron/utils/proxyUtils");

function initAutoUpdater(log, settings, proxyRepo, secretRepo, getSettings) {

  log.info("AutoUpdate is active");

  // Stable reads `latest.yml`; beta reads prerelease builds (`beta.yml`, and
  // GitHub prereleases). Resolved live so a channel change applies on the next
  // manual check without restarting the app.
  const currentSettings = () => (typeof getSettings === 'function' ? getSettings() : settings);
  function applyChannel() {
    const channel = currentSettings()?.general?.updateChannel === 'beta' ? 'beta' : 'latest';
    autoUpdater.channel = channel;
    autoUpdater.allowPrerelease = channel !== 'latest';
    log.info(`Update channel: ${channel}`);
    return channel;
  }

  autoUpdater.logger = log;
  // Unsigned/self-built macOS apps fail Squirrel.Mac code-signature
  // verification ("Apple cannot verify"). Disable it on darwin so
  // dev/unsigned builds can still install downloaded updates.
  autoUpdater.verifyUpdateCodeSignature = process.platform !== 'darwin';
  autoUpdater.autoInstallOnAppQuit = true;

  const isDev = process.env.NODE_ENV === 'development';

  const savedEnv = {
    HTTP_PROXY: process.env.HTTP_PROXY,
    HTTPS_PROXY: process.env.HTTPS_PROXY,
    NO_PROXY: process.env.NO_PROXY,
  };

  let proxyUrl = null;
  let savedProxyUrl = null;
  if (settings?.general?.proxyId && proxyRepo()?.proxies) {
    const proxy = proxyRepo()?.proxies.find(p => p.id === settings.general.proxyId);
    if (proxy) {
      proxyUrl = getProxyUrl(proxy, secretRepo, log);
      savedProxyUrl = proxyUrl;
    }
  }

  function applyProxyEnv() {
    if (savedProxyUrl) {
      process.env.HTTP_PROXY = savedProxyUrl;
      process.env.HTTPS_PROXY = savedProxyUrl;
      process.env.NO_PROXY = '127.0.0.1,localhost';
    }
  }

  function restoreProxyEnv() {
    ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'].forEach(key => {
      if (savedEnv[key]) {
        process.env[key] = savedEnv[key];
      } else {
        delete process.env[key];
      }
    });
  }

  applyProxyEnv();

  // Auto check only in production when autoUpdate is enabled
  applyChannel();
  if (!isDev) {
    autoUpdater.checkForUpdatesAndNotify();
  }

  let envRestored = false;
  function restoreOnce() {
    if (envRestored) return;
    envRestored = true;
    restoreProxyEnv();
  }

  // IPC handler for manual "Check for Updates" button in settings
  ipcMain.on('check-for-updates', () => {
    log.info('Manual update check triggered');
    envRestored = false;
    applyProxyEnv();
    applyChannel();
    autoUpdater.checkForUpdatesAndNotify();
  });

  autoUpdater.on('update-available', (info) => {
    dialog
      .showMessageBox({
        type: 'info',
        title: 'Update Available',
        message: `A new version (${info.version}) is available. Do you want to download it now?`,
        buttons: ['Yes', 'No'],
      })
      .then((response) => {
        if (response.response === 0) {
          autoUpdater.downloadUpdate();
        } else {
          restoreOnce();
          log.info('User declined the update.');
        }
      });
  });

  autoUpdater.on('update-downloaded', () => {
    restoreOnce();
    dialog.showMessageBox({
      type: 'info',
      title: 'Update Ready',
      message: 'A new version has been downloaded. Restart to install?',
      buttons: ['Restart', 'Later'],
    }).then((result) => {
      if (result.response === 0) {
        // quitAndInstall must be allowed to close windows itself.
        // Previously we manually closed windows + app.exit() first,
        // which killed the Squirrel.Mac installer before it ran.
        // Also quit all other windows cleanly to unblock quitting.
        BrowserWindow.getAllWindows().forEach((win) => {
          if (!win.isDestroyed()) win.removeAllListeners('close');
        });
        autoUpdater.quitAndInstall(true, true);
      }
    });
  });

  autoUpdater.on('error', (error) => {
    restoreOnce();
    log.error('Error during update:', error);
  });
}


module.exports = { initAutoUpdater };
