/**
 * Node / headless PlatformServices implementation.
 *
 * Used by `src-protocol` (MCP/ACP/CLI), scripts, and as the default when a
 * caller does not inject a platform. Must stay pure Node — no Electron.
 *
 * Keyring semantics: prefer the OS keyring via keytar (same identity as the
 * desktop app, so a headless run can read a key the GUI stored). When keytar
 * is unavailable (common on servers without Secret Service) fall back to a
 * 0600 JSON file at `<configDir>/.keyring.json`, keyed by `service/account`.
 * Master-key resolution still prefers explicit / env / $YAET_MASTER_KEY_FILE
 * before ever reaching the keyring (see credentials/masterKey.js).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const { Logger } = require('./logger');
const { getAppConfigPath } = require('../services/envConfig');

function loadKeytar() {
  try {
    return require('keytar');
  } catch {
    return null;
  }
}

function keyringFilePath(configDir) {
  return path.join(configDir, '.keyring.json');
}

function readKeyringFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch {
    return {};
  }
}

function writeKeyringFile(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch {}
}

function fileKeyring(configDir) {
  const file = keyringFilePath(configDir);
  const keyOf = (service, account) => `${service}\u0000${account}`;
  return {
    async get(service, account) {
      const data = readKeyringFile(file);
      const value = data[keyOf(service, account)];
      return value == null ? null : value;
    },
    async set(service, account, password) {
      const data = readKeyringFile(file);
      data[keyOf(service, account)] = password;
      writeKeyringFile(file, data);
    },
    async delete(service, account) {
      const data = readKeyringFile(file);
      delete data[keyOf(service, account)];
      writeKeyringFile(file, data);
    },
  };
}

function createKeyring(configDir) {
  const keytar = loadKeytar();
  if (keytar) {
    return {
      get: (service, account) => keytar.getPassword(service, account),
      set: (service, account, password) => keytar.setPassword(service, account, password),
      delete: (service, account) => keytar.deletePassword(service, account),
    };
  }
  return fileKeyring(configDir);
}

function createShell() {
  return {
    async openPath(target) {
      const cmd = process.platform === 'darwin' ? 'open'
        : process.platform === 'win32' ? 'cmd'
        : 'xdg-open';
      const args = process.platform === 'win32' ? ['/c', 'start', '', target] : [target];
      return new Promise((resolve) => {
        const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
        child.on('error', (err) => resolve(String(err.message || err)));
        child.on('spawn', () => {
          child.unref();
          resolve('');
        });
      });
    },
    async openExternal(url) {
      return this.openPath(url);
    },
  };
}

/**
 * @param {Object} [options]
 * @param {Object} [options.logger] - override logger
 * @param {string} [options.name] - logger name
 * @param {string} [options.level] - logger level (debug/info/warn/error)
 * @param {string} [options.appVersion]
 * @returns {Object} PlatformServices
 */
function createNodePlatform(options = {}) {
  const configDir = getAppConfigPath();
  return {
    logger: options.logger || new Logger(options.name || 'yaet', options.level || 'debug'),
    paths: {
      configDir,
      userData: configDir,
      temp: os.tmpdir(),
      appVersion: options.appVersion || process.env.npm_package_version || '',
    },
    keyring: createKeyring(configDir),
    shell: createShell(),
    spawn,
  };
}

module.exports = { createNodePlatform, createKeyring, fileKeyring };
