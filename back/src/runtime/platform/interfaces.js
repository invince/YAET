/**
 * PlatformServices contract — the only capabilities runtime core may assume.
 *
 * src-runtime is pure Node: it must never load Electron. Anything that
 * differs between hosts (Electron desktop, headless Node, tests, a future
 * mobile host) is expressed by this small object and injected at construction.
 *
 *   platform = {
 *     logger:   { debug, info, warn, error },
 *     paths:    { configDir, userData, temp, appVersion },
 *     keyring:  { get(service, account), set(service, account, password),
 *                 delete(service, account) },
 *     shell:    { openPath(path), openExternal(url) },
 *     spawn:    child_process.spawn,
 *   }
 *
 * Keep it deliberately small — five capabilities, not a framework.
 */

const REQUIRED = ['logger', 'paths', 'keyring', 'shell', 'spawn'];

/**
 * Validate a platform object. Throws a descriptive error for a missing
 * capability so wiring mistakes fail loudly at startup instead of deep inside
 * a request.
 */
function assertPlatform(platform) {
  if (!platform || typeof platform !== 'object') {
    throw new Error('PlatformServices: platform object is required');
  }
  for (const key of REQUIRED) {
    if (!platform[key]) {
      throw new Error(`PlatformServices: missing "${key}"`);
    }
  }
  for (const method of ['debug', 'info', 'warn', 'error']) {
    if (typeof platform.logger[method] !== 'function') {
      throw new Error(`PlatformServices: logger.${method} must be a function`);
    }
  }
  for (const method of ['get', 'set', 'delete']) {
    if (typeof platform.keyring[method] !== 'function') {
      throw new Error(`PlatformServices: keyring.${method} must be a function`);
    }
  }
  for (const method of ['openPath', 'openExternal']) {
    if (typeof platform.shell[method] !== 'function') {
      throw new Error(`PlatformServices: shell.${method} must be a function`);
    }
  }
  return platform;
}

module.exports = { assertPlatform, REQUIRED };
