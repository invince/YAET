/**
 * SSH host-key handshake helpers shared by the CLI, MCP/ACP tools and ops.
 *
 * The connector itself is injected (`createSession`) so this module stays pure
 * Node and does not import any plugin implementation.
 */
const { Logger } = require('../platform/logger');
const { KnownHostsService } = require('../services/knownHostsService');

const log = new Logger('ssh-handshake');

function normalizeFingerprint(value) {
  if (!value) return null;
  const bare = String(value).replace(/^sha256:/i, '').replace(/=+$/, '');
  if (!/^[A-Za-z0-9+/]{40,50}$/.test(bare)) {
    throw new Error(`Fingerprint must be in SHA256:<base64> form — got '${value}'`);
  }
  // Base64 is case-sensitive; preserve it so "exact fingerprint" really means
  // exact. Only the optional algorithm prefix and padding are normalized.
  return bare;
}

/**
 * Connect with the barest command possible and let the connector classify the
 * host key. On success the key was already pinned; on HOST_KEY_* errors
 * `result.details` carries what the server presented.
 *
 * @param {object} config resolved SSH config
 * @param {object} deps
 * @param {function} deps.createSession (config) => session with `.exec(cmd, secs)`
 * @param {object} [deps.logger]
 * @param {function} [deps.getService] () => KnownHostsService
 */
async function handshake(config, deps = {}) {
  const { createSession, getService } = deps;
  if (typeof createSession !== 'function') {
    throw Object.assign(new Error('SSH session factory not provided'), {
      code: 'SSH_RUNTIME_UNAVAILABLE',
    });
  }
  const logger = deps.logger || log;
  const svc = getService ? getService() : new KnownHostsService(logger);
  const session = createSession(config);
  try {
    await session.exec('true', 15);
    const entries = svc.list().filter(
      (e) => e.host === config.host && e.port === (config.port || 22),
    );
    return { status: 'MATCH', entries };
  } catch (err) {
    if (err.code === 'HOST_KEY_UNKNOWN' || err.code === 'HOST_KEY_CHANGED') {
      return { status: err.code, details: err.details || {} };
    }
    throw err;
  }
}

module.exports = { handshake, normalizeFingerprint };
