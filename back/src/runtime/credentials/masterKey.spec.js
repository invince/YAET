/**
 * Master-key resolution precedence: explicit > env > file > keyring.
 * Run: node --test back/src/runtime/credentials/masterKey.spec.js
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { resolveMasterKey, resolveMasterKeyWithSource, readKeyFile } = require('./masterKey');

let tmp;
const saved = {};

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-mk-'));
  saved.NODE_ENV = process.env.NODE_ENV;
  saved.YAET_MASTER_KEY = process.env.YAET_MASTER_KEY;
  saved.YAET_MASTER_KEY_FILE = process.env.YAET_MASTER_KEY_FILE;
  delete process.env.NODE_ENV;
  delete process.env.YAET_MASTER_KEY;
  delete process.env.YAET_MASTER_KEY_FILE;
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function writeKey(name, content) {
  const p = path.join(tmp, name);
  fs.writeFileSync(p, content, { mode: 0o600 });
  return p;
}

function keyring(value) {
  return { get: async () => value };
}

describe('readKeyFile', () => {
  it('strips one trailing newline only', () => {
    const p = writeKey('k', 'secret\n');
    assert.equal(readKeyFile(p), 'secret');

    const crlf = writeKey('k2', 'secret\r\n');
    assert.equal(readKeyFile(crlf), 'secret');

    const twice = writeKey('k3', 'secret\n\n');
    assert.equal(readKeyFile(twice), 'secret\n');
  });
});

describe('resolveMasterKeyWithSource', () => {
  it('prefers an explicit key over everything else', async () => {
    process.env.YAET_MASTER_KEY = 'from-env';
    const r = await resolveMasterKeyWithSource('from-arg', keyring('from-keyring'));
    assert.deepEqual(r, { key: 'from-arg', source: 'explicit' });
  });

  it('prefers YAET_MASTER_KEY over file and keyring', async () => {
    process.env.YAET_MASTER_KEY = 'from-env';
    process.env.YAET_MASTER_KEY_FILE = writeKey('k', 'from-file\n');
    const r = await resolveMasterKeyWithSource(undefined, keyring('from-keyring'));
    assert.deepEqual(r, { key: 'from-env', source: 'env:YAET_MASTER_KEY' });
  });

  it('reads YAET_MASTER_KEY_FILE before the keyring', async () => {
    const p = writeKey('k', 'from-file\n');
    process.env.YAET_MASTER_KEY_FILE = p;
    const r = await resolveMasterKeyWithSource(undefined, keyring('from-keyring'));
    assert.deepEqual(r, { key: 'from-file', source: `file:${p}` });
  });

  it('errors when the key file cannot be read', async () => {
    process.env.YAET_MASTER_KEY_FILE = path.join(tmp, 'missing');
    await assert.rejects(
      resolveMasterKeyWithSource(undefined, keyring('x')),
      /Cannot read YAET_MASTER_KEY_FILE/,
    );
  });

  it('falls back to the keyring', async () => {
    const r = await resolveMasterKeyWithSource(undefined, keyring('from-keyring'));
    assert.deepEqual(r, { key: 'from-keyring', source: 'keyring' });
  });

  it('errors when the keyring has no key', async () => {
    await assert.rejects(
      resolveMasterKeyWithSource(undefined, keyring(null)),
      /No master key found/,
    );
  });

  it('errors when the keyring throws', async () => {
    const throwing = { get: async () => { throw new Error('keytar unavailable'); } };
    await assert.rejects(
      resolveMasterKeyWithSource(undefined, throwing),
      /No master key found/,
    );
  });

  it('resolveMasterKey returns just the key', async () => {
    assert.equal(await resolveMasterKey('explicit', keyring(null)), 'explicit');
  });
});
