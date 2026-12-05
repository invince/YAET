/**
 * Config ops — plain-function surface over ConfigService, plus the schema
 * version / migration helpers the structure doc asks for (§4).
 *
 * IPC and CLI share this path so neither of them re-implements "write the file
 * safely" or "upgrade the file's shape".
 */
const CONFIG_SCHEMA_FIELD = 'schemaVersion';

/** Version stamped on files this build writes. */
const CONFIG_SCHEMA_VERSION = 1;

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

async function load(configService, file, encrypted = false) {
  return configService.load(file, encrypted);
}

async function save(configService, file, data, encrypted = false) {
  return configService.save(file, data, encrypted);
}

module.exports = {
  CONFIG_SCHEMA_FIELD,
  CONFIG_SCHEMA_VERSION,
  readSchemaVersion,
  migrate,
  load,
  save,
};
