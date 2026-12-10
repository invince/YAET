/**
 * Ciphertext envelope status + upgrade (ops level, no Electron).
 *
 * The renderer offers the upgrade based on `cipherStatus()`, so the two things
 * that must hold: a legacy file really is reported as legacy, and a failed file
 * is reported as failed **without** being touched (upgrading must never be the
 * step that loses data).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const CryptoJS = require('crypto-js');
const { createSecurityOps } = require('./security');
const { encryptString, decryptString, cipherVersionOf, CIPHER_VERSION } = require('../services/cipherFormat');

const KEY = 'ops-spec-key';

function fakeServices(files = {}) {
  const store = new Map(Object.entries(files));
  const saves = [];
  const configService = {
    async load(name) {
      return store.has(name) ? store.get(name) : undefined;
    },
    async save(name, data) {
      saves.push(name);
      store.set(name, data);
      return true;
    },
  };
  const securityService = {
    async get() { return KEY; },
    async save() {},
    async delete() {},
  };
  const log = { info() {}, warn() {}, error() {} };
  return { ops: createSecurityOps({ log, securityService, configService }), store, saves };
}

const legacy = (obj) => CryptoJS.AES.encrypt(JSON.stringify(obj), KEY).toString();

test('cipherStatus reports each store envelope and lists the legacy ones', async () => {
  const { ops } = fakeServices({
    'profiles.json': legacy({ profiles: [] }),
    'secrets.json': encryptString(JSON.stringify({ secrets: [] }), KEY),
  });
  const status = await ops.cipherStatus();
  assert.equal(status.current, CIPHER_VERSION);
  const byFile = Object.fromEntries(status.files.map((f) => [f.file, f.version]));
  assert.equal(byFile['profiles.json'], 0);
  assert.equal(byFile['secrets.json'], CIPHER_VERSION);
  assert.deepEqual(status.legacy.map((f) => f.file), ['profiles.json']);
});

test('upgradeEnvelopes rewrites legacy stores and leaves current ones alone', async () => {
  const { ops, store, saves } = fakeServices({
    'profiles.json': legacy({ profiles: [{ id: 'p1' }] }),
    'secrets.json': encryptString(JSON.stringify({ secrets: [] }), KEY),
  });
  const result = await ops.upgradeEnvelopes();

  assert.equal(result.ok, true);
  const byFile = Object.fromEntries(result.results.map((r) => [r.file, r]));
  assert.equal(byFile['profiles.json'].status, 'upgraded');
  assert.equal(byFile['profiles.json'].from, 0);
  assert.equal(byFile['secrets.json'].status, 'current');

  // Only the legacy file was written, and it now decrypts as v2.
  assert.deepEqual(saves, ['profiles.json']);
  const onDisk = store.get('profiles.json');
  assert.equal(cipherVersionOf(onDisk), CIPHER_VERSION);
  assert.deepEqual(JSON.parse(decryptString(onDisk, KEY)), { profiles: [{ id: 'p1' }] });

  // Idempotent: a second run has nothing to do.
  const again = await ops.upgradeEnvelopes();
  assert.equal(again.ok, true);
  assert.ok(again.results.every((r) => r.status === 'current'));
});

test('a corrupt store is reported and left untouched', async () => {
  const corrupt = 'v2:600000:AAAA:BBBB:CCCC:DDDD:EEEE';
  const { ops, store, saves } = fakeServices({
    'profiles.json': corrupt,
    'secrets.json': legacy({ secrets: [] }),
  });
  const result = await ops.upgradeEnvelopes();

  assert.equal(result.ok, false);
  const failed = result.results.find((r) => r.file === 'profiles.json');
  assert.ok(failed.status === 'failed' || failed.status === 'unreadable');
  assert.equal(store.get('profiles.json'), corrupt, 'a failed file must not be rewritten');
  // The healthy file in the same batch still upgraded.
  assert.equal(result.results.find((r) => r.file === 'secrets.json').status, 'upgraded');
  assert.deepEqual(saves, ['secrets.json']);
});

test('dryRun reports what would change without writing', async () => {
  const { ops, saves } = fakeServices({ 'profiles.json': legacy({ profiles: [] }) });
  const result = await ops.upgradeEnvelopes({ dryRun: true });
  assert.equal(result.ok, true);
  assert.equal(result.results[0].status, 'upgradable');
  assert.deepEqual(saves, []);
});

test('upgrade refuses to run without a master key', async () => {
  const { ops } = fakeServices({ 'profiles.json': legacy({ profiles: [] }) });
  // shadow the key lookup with an empty keyring
  const noKey = createSecurityOps({
    log: { info() {}, warn() {}, error() {} },
    securityService: { async get() { return null; }, async save() {}, async delete() {} },
    configService: { async load() { return undefined; }, async save() { throw new Error('must not write'); } },
  });
  assert.ok(ops);
  const result = await noKey.upgradeEnvelopes();
  assert.deepEqual(result, { ok: false, reason: 'no-key', current: CIPHER_VERSION, results: [] });
});
