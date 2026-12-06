/**
 * Persistent policy grants (Phase C, #280).
 *
 * A grant is one approval remembered for a scope + TTL. It can only relax an
 * `ask` to `allow`: a deny from the rule table is a floor and is never
 * overridden. The file is plain JSON (`policy.grants.json`) written atomically
 * through the same config path as every other YAET file.
 *
 * Scope grammar:
 *   profile:<id>#<verb>
 *   session:<id>#<verb>
 *   path:<glob>
 *   tunnel:<id>@<srcIP>
 */
const fs = require('node:fs');
const path = require('node:path');
const { getAppConfigPath } = require('../services/envConfig');
const {
  CONFIG_SCHEMA_VERSION,
  readSchemaVersion,
  load: loadConfig,
  save: saveConfig,
} = require('../ops/config');

const POLICY_GRANTS_FILE = 'policy.grants.json';
const GRANT_SCHEMA_VERSION = 1;
const DEFAULT_GRANT_TTL_MS = 10 * 60 * 1000;

function toIso(ms) {
  return new Date(ms).toISOString();
}

function toMs(value) {
  const ms = typeof value === 'number' ? value : Date.parse(String(value || ''));
  return Number.isFinite(ms) ? ms : null;
}

function globToRegExp(glob) {
  let out = '^';
  const source = String(glob || '');
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '*') {
      if (source[i + 1] === '*') {
        out += '.*';
        i += 1;
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if ('\\^$+.()|{}[]'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(`${out}$`);
}

function splitScope(scope) {
  const text = String(scope || '');
  const at = text.indexOf(':');
  if (at <= 0) return null;
  return { kind: text.slice(0, at), value: text.slice(at + 1) };
}

function asTarget(target) {
  if (target == null) return {};
  if (typeof target === 'string') return { scope: target, path: target };
  return target;
}

/**
 * Does a stored grant scope cover this request?
 * `target` may be a scope string or an object with
 * { profileId, sessionId, tunnelId, srcIP, path, verb, scopes }.
 */
function scopeMatches(grantScope, target) {
  const parsed = splitScope(grantScope);
  if (!parsed) return false;
  if (typeof target === 'string' && target === grantScope) return true;
  const t = asTarget(target);
  if (Array.isArray(t.scopes) && t.scopes.includes(grantScope)) return true;

  const verbOk = !t.verb || !parsed.value.includes('#')
    || parsed.value.endsWith(`#${t.verb}`);

  switch (parsed.kind) {
    case 'profile': {
      const [id] = parsed.value.split('#');
      return verbOk && !!t.profileId && String(t.profileId) === id;
    }
    case 'session': {
      const [id] = parsed.value.split('#');
      return verbOk && !!t.sessionId && String(t.sessionId) === id;
    }
    case 'tunnel': {
      const at = parsed.value.lastIndexOf('@');
      const id = at >= 0 ? parsed.value.slice(0, at) : parsed.value;
      const ip = at >= 0 ? parsed.value.slice(at + 1) : '';
      return !!t.tunnelId && String(t.tunnelId) === id
        && (ip === '' || String(t.srcIP || '') === ip);
    }
    case 'path': {
      const candidate = t.path || t.resource;
      if (!candidate) return false;
      return globToRegExp(parsed.value).test(String(candidate));
    }
    default:
      return t.scope === grantScope;
  }
}

/** Candidate scopes for an action, used by the decision gate. */
function scopesForAction(action, context = {}) {
  const verb = action && action.verb;
  const scopes = [];
  const profileId = context.profileId || (action && action.profileId);
  if (profileId) scopes.push(`profile:${profileId}#${verb}`);
  if (context.sessionId) scopes.push(`session:${context.sessionId}#${verb}`);
  if (action && action.resource && String(verb || '').startsWith('files.')) {
    scopes.push(`path:${action.resource}`);
  }
  if (context.tunnelId) scopes.push(`tunnel:${context.tunnelId}@${context.srcIP || ''}`);
  return scopes;
}

class GrantStore {
  constructor({
    configService,
    filePath,
    now = Date.now,
    log,
    defaultTtlMs = DEFAULT_GRANT_TTL_MS,
    schemaVersion = GRANT_SCHEMA_VERSION,
  } = {}) {
    this.configService = configService || null;
    this.filePath = filePath || path.join(getAppConfigPath(), POLICY_GRANTS_FILE);
    this.now = now;
    this.log = log || console;
    this.defaultTtlMs = defaultTtlMs;
    this.schemaVersion = schemaVersion;
    this.grants = [];
  }

  async load() {
    let data;
    try {
      data = await this._read();
    } catch (err) {
      this.log.warn?.(`Grants: ignoring unreadable ${POLICY_GRANTS_FILE}: ${err.message}`);
      this.grants = [];
      return this.grants;
    }
    if (!data || typeof data !== 'object') {
      this.grants = [];
      return this.grants;
    }
    if (readSchemaVersion(data) > this.schemaVersion) {
      this.log.warn?.(`Grants: schemaVersion ${readSchemaVersion(data)} is newer than ${this.schemaVersion}; ignoring all grants`);
      this.grants = [];
      return this.grants;
    }

    const raw = Array.isArray(data.grants) ? data.grants : [];
    const now = this.now();
    const kept = [];
    for (const grant of raw) {
      if (!grant || typeof grant !== 'object' || typeof grant.scope !== 'string') continue;
      const expiresAt = toMs(grant.expiresAt);
      if (expiresAt == null || expiresAt <= now) continue;
      kept.push(grant);
    }
    this.grants = kept;
    if (kept.length !== raw.length) {
      // Expired / malformed entries are dropped from the file too.
      await this._persist().catch((err) => this.log.warn?.(`Grants: prune write failed: ${err.message}`));
    }
    return this.grants;
  }

  list() {
    this._pruneExpired();
    return this.grants.slice();
  }

  find(target) {
    const now = this.now();
    for (const grant of this.grants) {
      const expiresAt = toMs(grant.expiresAt);
      if (expiresAt == null || expiresAt <= now) continue;
      if (scopeMatches(grant.scope, target)) return grant;
    }
    return null;
  }

  /**
   * Issue a grant. ttl <= 0 is a no-op: nothing is remembered and nothing is
   * written. The in-memory entry is visible immediately; persistence settles
   * asynchronously.
   */
  async issue({ scope, policyId, ttlMs = this.defaultTtlMs, issuedBy = 'user', requestId } = {}) {
    if (!scope || !(Number(ttlMs) > 0)) return null;
    const now = this.now();
    const grant = {
      id: `g_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      scope: String(scope),
      policyId: String(policyId || 'grant'),
      issuedAt: toIso(now),
      expiresAt: toIso(now + Number(ttlMs)),
      issuedBy: String(issuedBy || 'user'),
      requestId: requestId || null,
    };
    this.grants.push(grant);
    await this._persist();
    return grant;
  }

  async revoke(id) {
    const before = this.grants.length;
    this.grants = this.grants.filter((grant) => grant.id !== id);
    if (this.grants.length === before) return false;
    await this._persist();
    return true;
  }

  async revokeScope(scope) {
    return this.revokeScopePrefix(scope, { exact: true });
  }

  /** Revoke every grant whose scope starts with `prefix` (memory first). */
  async revokeScopePrefix(prefix, { exact = false } = {}) {
    const before = this.grants.length;
    this.grants = this.grants.filter((grant) => (
      exact ? grant.scope !== prefix : !String(grant.scope).startsWith(prefix)
    ));
    if (this.grants.length === before) return 0;
    await this._persist();
    return before - this.grants.length;
  }

  _pruneExpired() {
    const now = this.now();
    const before = this.grants.length;
    this.grants = this.grants.filter((grant) => {
      const expiresAt = toMs(grant.expiresAt);
      return expiresAt != null && expiresAt > now;
    });
    return before - this.grants.length;
  }

  async _read() {
    if (this.configService) return loadConfig(this.configService, POLICY_GRANTS_FILE);
    if (!fs.existsSync(this.filePath)) return undefined;
    const raw = await fs.promises.readFile(this.filePath, 'utf8');
    return JSON.parse(raw);
  }

  async _persist() {
    const data = { schemaVersion: this.schemaVersion, grants: this.grants };
    if (this.configService) return saveConfig(this.configService, POLICY_GRANTS_FILE, data);
    const dir = path.dirname(this.filePath);
    await fs.promises.mkdir(dir, { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    await fs.promises.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
    await fs.promises.rename(tmp, this.filePath);
    return true;
  }
}

module.exports = {
  POLICY_GRANTS_FILE,
  GRANT_SCHEMA_VERSION,
  DEFAULT_GRANT_TTL_MS,
  CONFIG_SCHEMA_VERSION,
  GrantStore,
  scopeMatches,
  scopesForAction,
  globToRegExp,
};
