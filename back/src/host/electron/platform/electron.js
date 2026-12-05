/**
 * Electron PlatformServices implementation.
 *
 * Implements the src-runtime/platform/interfaces contract using desktop-only
 * facilities: electron-log for logging, app.getPath for paths, keytar for the
 * keyring, and Electron's shell for opening files/URLs.
 *
 * This is the only place in src-electron allowed to touch keytar/electron-log
 * for platform capabilities; runtime core receives this object by injection.
 */
const { app, shell } = require('electron');
const electronLog = require('electron-log');
const { spawn } = require('child_process');

const { getAppConfigPath } = require('../../../runtime/services/envConfig');

// Lazy so e2e (which mocks the keyring-backed services) never loads the
// native keytar module just by requiring this file.
function keytar() {
  return require('keytar');
}

function createElectronPlatform(options = {}) {
  const logger = options.logger || electronLog;

  return {
    logger,
    paths: {
      configDir: getAppConfigPath(),
      userData: app.getPath('userData'),
      temp: app.getPath('temp'),
      appVersion: app.getVersion(),
    },
    keyring: {
      get: (service, account) => keytar().getPassword(service, account),
      set: (service, account, password) => keytar().setPassword(service, account, password),
      delete: (service, account) => keytar().deletePassword(service, account),
    },
    shell: {
      openPath: (target) => shell.openPath(target),
      openExternal: (url) => shell.openExternal(url),
    },
    spawn,
  };
}

module.exports = { createElectronPlatform };
