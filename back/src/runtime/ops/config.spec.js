const test = require('node:test');
const assert = require('node:assert/strict');
const { migrate, readSchemaVersion, CONFIG_SCHEMA_VERSION, loadMigrated, stampEncryptedPayload, registerMigration, migrationsFor } = require('./config');

const silentLog = { info() {}, warn() {}, error() {} };

function memoryConfig(initial = {}) {
  const files = { ...initial };
  const backups = [];
  return {
    files,
    backups,
    async load(name) { return files[name]; },
    async save(name, data) { files[name] = data; },
    async backupBeforeMigration(name, version) { backups.push(`${name}@${version}`); },
  };
}


test('config ops: migrate applies steps in order and stamps the version', () => {
  const data = { schemaVersion: 1, profiles: [{ id: 'a' }] };
  const res = migrate(data, [
    { version: 3, up: (d) => ({ ...d, three: true }) },
    { version: 2, up: (d) => ({ ...d, profiles: d.profiles.map((p) => ({ ...p, name: 'n' })) }) },
  ], 3);
  assert.deepEqual(res.applied, [2, 3]);
  assert.equal(res.data.schemaVersion, 3);
  assert.equal(res.data.three, true);
  assert.equal(res.data.profiles[0].name, 'n');
});

test('config ops: migrate is a no-op when the file is already current', () => {
  const data = { schemaVersion: 3, keep: 1 };
  const res = migrate(data, [{ version: 2, up: () => { throw new Error('must not run'); } }], 3);
  assert.deepEqual(res.applied, []);
  assert.equal(res.data.keep, 1);
});

test('config ops: an unversioned file is stamped, not crashed on', () => {
  assert.equal(readSchemaVersion({}), 0);
  assert.equal(readSchemaVersion(null), 0);
  const res = migrate({ a: 1 }, [], CONFIG_SCHEMA_VERSION);
  assert.deepEqual(res.applied, [CONFIG_SCHEMA_VERSION]);
  assert.equal(res.data.schemaVersion, CONFIG_SCHEMA_VERSION);
  assert.equal(res.data.a, 1);
});

test('config ops: loadMigrated stamps a v0 plaintext file and keeps every field', async () => {
  const svc = memoryConfig({ 'settings.json': { ai: { model: 'x' }, theme: 'dark' } });
  const out = await loadMigrated(svc, 'settings.json', { log: silentLog });
  assert.equal(out.schemaVersion, CONFIG_SCHEMA_VERSION);
  assert.deepEqual(out.ai, { model: 'x' });
  assert.equal(out.theme, 'dark');
  assert.equal(svc.files['settings.json'].schemaVersion, CONFIG_SCHEMA_VERSION);
  assert.deepEqual(svc.backups, ['settings.json@0']);

  // Second pass is a no-op: no new backup, no rewrite.
  const again = await loadMigrated(svc, 'settings.json', { log: silentLog });
  assert.equal(again.schemaVersion, CONFIG_SCHEMA_VERSION);
  assert.deepEqual(svc.backups, ['settings.json@0']);
});

test('config ops: loadMigrated decrypts, migrates and re-encrypts an encrypted store', async () => {
  const svc = memoryConfig({ 'profiles.json': 'enc:' + JSON.stringify({ profiles: [{ id: 'a' }] }) });
  const out = await loadMigrated(svc, 'profiles.json', {
    encrypted: true,
    decrypt: (c) => c.slice(4),
    encrypt: (p) => 'enc:' + p,
    log: silentLog,
  });
  assert.deepEqual(out.profiles, [{ id: 'a' }]);
  const stored = JSON.parse(svc.files['profiles.json'].slice(4));
  assert.equal(stored.schemaVersion, CONFIG_SCHEMA_VERSION);
  assert.deepEqual(stored.profiles, [{ id: 'a' }]);
  assert.deepEqual(svc.backups, ['profiles.json@0']);
});

test('config ops: loadMigrated never downgrades a newer file', async () => {
  const svc = memoryConfig({ 'settings.json': { schemaVersion: 99, keep: 1 } });
  const out = await loadMigrated(svc, 'settings.json', { log: silentLog });
  assert.equal(out.schemaVersion, 99);
  assert.equal(out.keep, 1);
  assert.deepEqual(svc.backups, []);
});

test('config ops: stampEncryptedPayload only touches unstamped JSON objects', () => {
  const stamped = JSON.parse(stampEncryptedPayload('{"a":1}'));
  assert.equal(stamped.schemaVersion, CONFIG_SCHEMA_VERSION);
  assert.equal(stamped.a, 1);

  assert.equal(stampEncryptedPayload('{"schemaVersion":1,"a":1}'), '{"schemaVersion":1,"a":1}');
  assert.equal(stampEncryptedPayload('not json'), 'not json');
  assert.equal(stampEncryptedPayload('[1,2]'), '[1,2]');
});

test('config ops: registerMigration extends a file chain in version order', () => {
  const file = 'custom-migration.json';
  registerMigration(file, { version: 2, up: (d) => ({ ...d, two: true }) });
  registerMigration(file, { version: 1, up: (d) => ({ ...d, one: true }) });
  assert.deepEqual(migrationsFor(file).map((s) => s.version), [1, 2]);
});
