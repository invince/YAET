/**
 * In-memory PlatformServices for unit tests.
 *
 * No fs, no keytar, no child_process: logger captures lines, keyring keeps a
 * Map, shell records calls, spawn throws unless a handler is supplied.
 */
const { Logger } = require('./logger');

function createFakePlatform(options = {}) {
  const lines = [];
  const keyringStore = new Map();
  const shellCalls = [];
  const keyOf = (service, account) => `${service}\u0000${account}`;

  const baseLogger = options.logger || new Logger(options.name || 'test', options.level || 'debug');
  const logger = {
    debug: (m, ...rest) => { lines.push(['debug', m, ...rest]); return baseLogger.debug?.(m); },
    info: (m, ...rest) => { lines.push(['info', m, ...rest]); return baseLogger.info?.(m); },
    warn: (m, ...rest) => { lines.push(['warn', m, ...rest]); return baseLogger.warn?.(m); },
    error: (m, ...rest) => { lines.push(['error', m, ...rest]); return baseLogger.error?.(m); },
  };

  return {
    logger,
    paths: {
      configDir: options.configDir || '/tmp/yaet-fake',
      userData: options.userData || '/tmp/yaet-fake',
      temp: options.temp || '/tmp',
      appVersion: options.appVersion || 'test',
    },
    keyring: {
      async get(service, account) {
        const v = keyringStore.get(keyOf(service, account));
        return v == null ? null : v;
      },
      async set(service, account, password) {
        keyringStore.set(keyOf(service, account), password);
      },
      async delete(service, account) {
        keyringStore.delete(keyOf(service, account));
      },
    },
    shell: {
      async openPath(target) {
        shellCalls.push(['openPath', target]);
        return '';
      },
      async openExternal(url) {
        shellCalls.push(['openExternal', url]);
        return '';
      },
    },
    spawn: options.spawn || (() => { throw new Error('spawn not implemented in fake platform'); }),
    // test-only inspection
    _lines: lines,
    _keyringStore: keyringStore,
    _shellCalls: shellCalls,
  };
}

module.exports = { createFakePlatform };
