const test = require('node:test');
const assert = require('node:assert/strict');
const { migrate, readSchemaVersion, CONFIG_SCHEMA_VERSION } = require('./config');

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
