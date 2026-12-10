/**
 * MCP/ACP SSH connection pool (Phase 2 of the agent tooling plan).
 *
 * A single Hermes multi-step task used to pay one full TCP + auth + host-key
 * handshake per ssh_execute/ssh_sudo_execute call. This pool keeps an
 * authenticated SshTerminalSession open (no PTY), runs each command on a fresh
 * SSH channel via execOnLiveSession(), and reuses it for a short idle window.
 *
 * Safety:
 * - The pool key includes an opaque in-process id for each resolved credential
 *   (never a digest of the secret itself), the jumper/proxy config and the
 *   known_hosts file stamp, so rotating any of them creates a new entry
 *   instead of silently reusing the old connection.
 * - A failed command invalidates the entry and retries once on a fresh
 *   connection, unless the failure is a host-key or sudo-password contract
 *   error (retrying those would just repeat the same answer).
 * - Idle timers are unref'ed; closeAll() is available for tests/shutdown.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { getAppConfigPath } = require('../services/envConfig');

const DEFAULT_TTL_MS = 60 * 1000;
const DEFAULT_MAX_REUSES = 100;

function envPositiveInt(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

// Non-secret pool-key digest (host/port/known_hosts stamp/opaque auth ids).
// Credential values never reach it: authFingerprint() only returns ids.
function stableHash(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function knownHostsStamp() {
  try {
    const file = path.join(getAppConfigPath(), 'known_hosts');
    const st = fs.statSync(file);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return 'none';
  }
}

// Secret value -> opaque id, this process only. The pool needs an identity for
// a credential, not a digest of it: an unsalted SHA-256 of a password is a
// dictionary lookup away from the plaintext. Ids are random UUIDs and never
// leave memory (the pool is rebuilt on restart, so cross-process stability is
// not needed).
const authIds = new Map();

function authFingerprint(value) {
  if (!value) return null;
  let id = authIds.get(value);
  if (!id) {
    id = crypto.randomUUID();
    authIds.set(value, id);
  }
  return id;
}

function configFingerprint(config) {
  const auth = {
    username: config.username || null,
    password: authFingerprint(config.password),
    privateKey: authFingerprint(config.privateKey),
    passphrase: authFingerprint(config.passphrase),
  };
  const jumper = config.jumper ? {
    host: config.jumper.host || null,
    port: Number(config.jumper.port) || 22,
    username: config.jumper.username || null,
    password: authFingerprint(config.jumper.password),
    privateKey: authFingerprint(config.jumper.privateKey),
    passphrase: authFingerprint(config.jumper.passphrase),
  } : null;
  const proxy = config.proxy ? {
    id: config.proxy.id || null,
    name: config.proxy.name || null,
    type: config.proxy.type || null,
    host: config.proxy.host || null,
    port: Number(config.proxy.port) || null,
    username: config.proxy.username || null,
    password: authFingerprint(config.proxy.password),
  } : null;

  return stableHash(JSON.stringify({
    host: config.host,
    port: Number(config.port) || 22,
    auth,
    jumper,
    proxy,
    knownHosts: knownHostsStamp(),
  }));
}

function poolKey(config) {
  const identity = config.profileId
    ? `profile:${config.profileId}`
    : `manual:${config.host}:${Number(config.port) || 22}:${config.username || ''}`;
  return `${identity}:${configFingerprint(config)}`;
}

function supportsReuse(session) {
  return !!(
    session
    && typeof session.connectForExec === 'function'
    && typeof session.execOnLiveSession === 'function'
    && typeof session.execWithSudoOnLiveSession === 'function'
    && typeof session.isConnected === 'function'
    && typeof session.close === 'function'
  );
}

function liveExecutor(session) {
  return {
    exec: (command, timeoutSeconds, opts = {}) => session.execOnLiveSession(
      command,
      Math.max(1, Number(timeoutSeconds) || 30) * 1000,
      opts,
    ),
    execWithSudo: (command, sudoPassword, timeoutSeconds, opts = {}) => session.execWithSudoOnLiveSession(
      command,
      sudoPassword,
      Math.max(1, Number(timeoutSeconds) || 30) * 1000,
      opts,
    ),
  };
}

function isRetryable(result) {
  if (!result || result.ok !== false) return false;
  return result.code !== 'HOST_KEY_UNKNOWN'
    && result.code !== 'HOST_KEY_CHANGED'
    && result.code !== 'SUDO_PASSWORD_MISSING';
}

class SshConnectionPool {
  constructor(options = {}) {
    if (typeof options.createSession !== 'function') {
      throw new Error('SshConnectionPool requires createSession(config)');
    }
    this.createSession = options.createSession;
    this.ttlMs = options.ttlMs || envPositiveInt('YAET_MCP_SSH_POOL_TTL_MS', DEFAULT_TTL_MS);
    this.maxReuses = options.maxReuses || envPositiveInt('YAET_MCP_SSH_POOL_MAX_REUSES', DEFAULT_MAX_REUSES);
    this.enabled = options.enabled == null
      ? process.env.YAET_MCP_SSH_POOL !== '0'
      : Boolean(options.enabled);
    this._entries = new Map();
    this._pending = new Map();
  }

  async acquire(config) {
    if (!this.enabled) {
      const session = this.createSession(config);
      return { session, executor: session, pooled: false };
    }

    const key = poolKey(config);
    const now = Date.now();
    const existing = this._entries.get(key);
    if (existing && !existing.closed
      && existing.uses < this.maxReuses
      && (existing.active > 0 || now - existing.lastUsed <= this.ttlMs)
      && await existing.session.isConnected()) {
      existing.uses += 1;
      existing.active += 1;
      this._disarmTimer(existing);
      return { session: existing.session, executor: liveExecutor(existing.session), pooled: true };
    }

    if (existing) await this._closeEntry(key);
    const pending = this._pending.get(key);
    if (pending) {
      // Wait for the in-flight handshake, then acquire again so this caller
      // gets its own active count and lease.
      await pending;
      return this.acquire(config);
    }

    const connecting = this._connect(config, key).finally(() => {
      this._pending.delete(key);
    });
    this._pending.set(key, connecting);
    return connecting;
  }

  async _connect(config, key) {
    const session = this.createSession(config);
    if (!supportsReuse(session)) {
      // Injected/fake session or a connector without live-channel support:
      // fall back to its existing one-shot exec contract.
      return { session, executor: session, pooled: false };
    }

    try {
      await session.connectForExec();
    } catch (err) {
      try { await session.close(); } catch { /* ignore */ }
      throw err;
    }

    const entry = {
      session,
      uses: 1,
      active: 1,
      lastUsed: Date.now(),
      closed: false,
      timer: null,
    };
    this._entries.set(key, entry);
    return { session, executor: liveExecutor(session), pooled: true };
  }

  /**
   * Mark one command as finished. The idle TTL only starts once no command is
   * using the connection, so a long-running command is never closed mid-flight
   * (which would otherwise force a retry and re-run a non-idempotent command).
   */
  release(config, lease) {
    const key = poolKey(config);
    const entry = this._entries.get(key);
    if (!entry || entry.closed || entry.session !== lease.session) return;
    entry.active = Math.max(0, entry.active - 1);
    if (entry.active === 0) {
      entry.lastUsed = Date.now();
      this._armTimer(key, entry);
    }
  }

  _armTimer(key, entry) {
    if (entry.active > 0) return;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      this._closeEntry(key).catch(() => {});
    }, this.ttlMs);
    if (typeof entry.timer.unref === 'function') entry.timer.unref();
  }

  _disarmTimer(entry) {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  }

  async _closeEntry(key) {
    const entry = this._entries.get(key);
    if (!entry) return;
    this._entries.delete(key);
    entry.closed = true;
    this._disarmTimer(entry);
    try { await entry.session.close(); } catch { /* ignore */ }
  }

  async invalidate(config) {
    await this._closeEntry(poolKey(config));
  }

  async closeAll() {
    const keys = Array.from(this._entries.keys());
    await Promise.all(keys.map((key) => this._closeEntry(key)));
    this._pending.clear();
  }

  stats() {
    return { entries: this._entries.size, pending: this._pending.size };
  }
}

function createSshPool(options) {
  return new SshConnectionPool(options);
}

/**
 * Run `fn(executor)` against a pooled session. If a pooled command fails in a
 * way that suggests the connection is gone, invalidate and retry once on a
 * fresh connection.
 */
async function runWithPool(pool, config, fn) {
  let lease = await pool.acquire(config);
  try {
    const result = await fn(lease.executor);
    if (lease.pooled && isRetryable(result)) {
      await pool.invalidate(config);
      lease = await pool.acquire(config);
      return await fn(lease.executor);
    }
    return result;
  } catch (err) {
    if (lease.pooled) await pool.invalidate(config);
    throw err;
  } finally {
    if (lease.pooled) {
      pool.release(config, lease);
    } else if (lease.session && typeof lease.session.close === 'function') {
      try { await lease.session.close(); } catch { /* ignore */ }
    }
  }
}

module.exports = {
  DEFAULT_TTL_MS,
  DEFAULT_MAX_REUSES,
  SshConnectionPool,
  createSshPool,
  runWithPool,
  poolKey,
  configFingerprint,
  authFingerprint,
  supportsReuse,
  isRetryable,
};
