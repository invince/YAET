/**
 * Config ops — plain-function surface over ConfigService, plus the schema
 * version / migration chain the structure doc asks for (§4).
 *
 * IPC and CLI share this path so neither of them re-implements "write the file
 * safely" or "upgrade the file's shape".
 */
const {
  PROFILES_JSON,
  SECRETS_JSON,
  PROXIES_JSON,
  TUNNELS_JSON,
} = require('../services/configService');

const CONFIG_SCHEMA_FIELD = 'schemaVersion';

/** Version stamped on files this build writes. */
const CONFIG_SCHEMA_VERSION = 1;

/**
 * Per-file migration steps, applied in `version` order by `migrate()`.
 * A step upgrades the payload *to* `version`; it must be idempotent and must
 * never drop fields it does not understand.
 */
const CONFIG_MIGRATIONS = {
  // v0 → v1: normalize the container field each store reads, without ever
  // replacing an existing value.
  [PROFILES_JSON]: [{ version: 1, up: (d) => ({ ...d, profiles: d.profiles === undefined ? [] : d.profiles }) }],
  [SECRETS_JSON]: [{ version: 1, up: (d) => ({ ...d, secrets: d.secrets === undefined ? [] : d.secrets }) }],
  [PROXIES_JSON]: [{ version: 1, up: (d) => ({ ...d, proxies: d.proxies === undefined ? [] : d.proxies }) }],
  [TUNNELS_JSON]: [{ version: 1, up: (d) => ({ ...d, tunnels: d.tunnels === undefined ? [] : d.tunnels }) }],
};

function migrationsFor(file) {
  return CONFIG_MIGRATIONS[file] || [];
}

function registerMigration(file, step) {
  if (!step || typeof step.up !== 'function' || !Number.isFinite(Number(step.version))) {
    throw new Error('registerMigration needs { version, up }');
  }
  if (!CONFIG_MIGRATIONS[file]) CONFIG_MIGRATIONS[file] = [];
  CONFIG_MIGRATIONS[file].push({ version: Number(step.version), up: step.up });
  CONFIG_MIGRATIONS[file].sort((a, b) => a.version - b.version);
  return CONFIG_MIGRATIONS[file];
}

function readSchemaVersion(data) {
  if (!data || typeof data !== 'object') return 0;
  const v = Number(data[CONFIG_SCHEMA_FIELD]);
  return Number.isFinite(v) && v > 0 ? v : 0;
}

/**
 * Apply `steps` ([{ version, up(data) }]) until `data` reaches `targetVersion`.
 * Steps are ordered by version; a step is skipped when the file is already at
 * or past it, so re-running is a no-op.
 *
 * @returns {{ data: object, applied: number[], from: number, to: number }}
 */
function migrate(data, steps = [], targetVersion = CONFIG_SCHEMA_VERSION) {
  const from = readSchemaVersion(data);
  let current = data && typeof data === 'object' ? { ...data } : {};
  const ordered = [...steps].sort((a, b) => a.version - b.version);
  const applied = [];

  for (const step of ordered) {
    if (typeof step?.up !== 'function') continue;
    if (step.version <= from) continue;
    if (step.version > targetVersion) break;
    const next = step.up(current);
    current = next && typeof next === 'object' ? next : current;
    current[CONFIG_SCHEMA_FIELD] = step.version;
    applied.push(step.version);
  }

  if (from === 0 && applied.length === 0 && targetVersion > 0) {
    // Nothing to transform, but stamp the shape so future migrations know.
    current[CONFIG_SCHEMA_FIELD] = targetVersion;
    applied.push(targetVersion);
  }

  return { data: current, applied, from, to: readSchemaVersion(current) };
}

/** Return a copy of an object payload stamped with the current schema version. */
function stampSchemaVersion(data, version = CONFIG_SCHEMA_VERSION) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  if (readSchemaVersion(data) >= version) return data;
  return { ...data, [CONFIG_SCHEMA_FIELD]: version };
}

/**
 * Stamp a JSON-string payload on its way into the cipher. Non-JSON strings,
 * arrays and already-stamped payloads are returned byte-for-byte unchanged.
 */
function stampEncryptedPayload(plaintext, version = CONFIG_SCHEMA_VERSION) {
  if (typeof plaintext !== 'string') return plaintext;
  let parsed;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    return plaintext;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return plaintext;
  if (parsed[CONFIG_SCHEMA_FIELD] !== undefined) return plaintext;
  return JSON.stringify(stampSchemaVersion(parsed, version));
}

/**
 * Read a config file, run the registered migration chain, and write the result
 * back atomically. Encrypted stores need `decrypt`/`encrypt` callbacks because
 * the schema version lives inside the ciphertext.
 *
 * Before overwriting, the pre-migration file is kept as
 * `<file>.bak-schema-<oldVersion>`.
 *
 * @returns the migrated payload (parsed object), or `raw` when the file cannot
 *          be migrated (missing decrypt callback / non-object payload).
 */
async function loadMigrated(configService, file, options = {}) {
  const { encrypted = false, decrypt, encrypt, log } = options;
  const raw = await configService.load(file, encrypted);
  if (raw === undefined) return undefined;

  let data;
  if (encrypted) {
    if (typeof decrypt !== 'function') return raw;
    const plaintext = await decrypt(raw);
    if (!plaintext) throw new Error(`${file}: cannot migrate, decryption returned nothing`);
    data = JSON.parse(plaintext);
  } else {
    data = typeof raw === 'string' ? JSON.parse(raw) : raw;
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;

  const from = readSchemaVersion(data);
  const { data: migrated, applied } = migrate(data, migrationsFor(file));
  const to = readSchemaVersion(migrated);
  if (from >= CONFIG_SCHEMA_VERSION || applied.length === 0) return data;

  await configService.backupBeforeMigration(file, from);
  if (encrypted) {
    if (typeof encrypt !== 'function') return migrated;
    await configService.save(file, await encrypt(JSON.stringify(migrated, null, 2)), true);
  } else {
    await configService.save(file, migrated, false);
  }
  log?.info?.(`${file}: schema migrated v${from} → v${to} (${applied.join(', ') || 'stamped'})`);
  return migrated;
}

async function load(configService, file, encrypted = false) {
  return configService.load(file, encrypted);
}

async function save(configService, file, data, encrypted = false) {
  return configService.save(file, data, encrypted);
}

module.exports = {
  CONFIG_SCHEMA_FIELD,
  CONFIG_SCHEMA_VERSION,
  CONFIG_MIGRATIONS,
  migrationsFor,
  registerMigration,
  readSchemaVersion,
  migrate,
  stampSchemaVersion,
  stampEncryptedPayload,
  loadMigrated,
  load,
  save,
};
