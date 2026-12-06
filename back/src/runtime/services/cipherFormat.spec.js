const test = require('node:test');
const assert = require('node:assert/strict');
const CryptoJS = require('crypto-js');
const {
  CIPHER_VERSION,
  CIPHER_PREFIX,
  KDF_ITERATIONS,
  cipherVersionOf,
  encryptString,
  decryptString,
  rewrapString,
} = require('./cipherFormat');

const KEY = 'test-master-key';

// Fixed key/salt/IVs so the envelope is reproducible: if an implementation
// change silently alters the format, this vector stops matching. Generated from
// the code itself — it pins behaviour, it does not prove the cipher.
const KAT_ENVELOPE = [
  'v2', '600000',
  'AQEBAQEBAQEBAQEBAQEBAQ==',
  'AgICAgICAgICAgIC',
  '9lUUuILq9p6faoxDVuDnvh9t9W9Uk/c4jckbJJE/8ZS2OAM+RjLRcZsNEOuHjEVa',
  'AwMDAwMDAwMDAwMD',
  'uUjmBElagJkNTB8IcCLUTfH5tRVfOAnsmhWmwA==',
].join(':');
const KAT_PLAINTEXT = '{"kat":true}';

function tamperField(envelope, index) {
  const parts = envelope.split(':');
  const raw = Buffer.from(parts[index], 'base64');
  raw[raw.length - 1] ^= 0xff;
  parts[index] = raw.toString('base64');
  return parts.join(':');
}

test('cipher: legacy unprefixed ciphertext still decrypts as v0', () => {
  const legacy = CryptoJS.AES.encrypt('{"a":1}', KEY).toString();
  assert.ok(!legacy.startsWith('v'));
  assert.equal(cipherVersionOf(legacy), 0);
  assert.equal(decryptString(legacy, KEY), '{"a":1}');
});

test('cipher: a v1 envelope from the previous build still decrypts', () => {
  const v1 = `v1:${CryptoJS.AES.encrypt('{"a":2}', KEY).toString()}`;
  assert.equal(cipherVersionOf(v1), 1);
  assert.equal(decryptString(v1, KEY), '{"a":2}');
});

test('cipher: new ciphertext is v2 and round-trips', () => {
  const out = encryptString('hello', KEY);
  assert.equal(CIPHER_VERSION, 2);
  assert.equal(CIPHER_PREFIX, 'v2:');
  assert.ok(out.startsWith('v2:'));
  assert.equal(cipherVersionOf(out), 2);
  assert.equal(out.split(':').length, 7);
  assert.equal(out.split(':')[1], String(KDF_ITERATIONS));
  assert.equal(decryptString(out, KEY), 'hello');
});

test('cipher: a fixed vector decrypts to the expected plaintext', () => {
  // The vector was built with the key 'kat-key' and fixed salt/IV/DEK.
  assert.equal(decryptString(KAT_ENVELOPE, 'kat-key'), KAT_PLAINTEXT);
});

test('cipher: tampering with the payload is detected, not silently decrypted', () => {
  const out = encryptString('{"secret":"value"}', KEY);
  const broken = tamperField(out, 6); // body
  assert.throws(
    () => decryptString(broken, KEY),
    (err) => err.code === 'CIPHER_INTEGRITY_FAILED',
  );
});

test('cipher: tampering with the wrapped data key is detected', () => {
  const out = encryptString('{"secret":"value"}', KEY);
  const broken = tamperField(out, 4); // wrapped DEK
  assert.throws(
    () => decryptString(broken, KEY),
    (err) => err.code === 'CIPHER_INTEGRITY_FAILED',
  );
});

test('cipher: the wrong key fails loudly instead of returning garbage', () => {
  const out = encryptString('{"secret":"value"}', KEY);
  assert.throws(
    () => decryptString(out, 'some-other-key'),
    (err) => err.code === 'CIPHER_INTEGRITY_FAILED',
  );
});

test('cipher: a malformed v2 envelope is a format error, not a crash', () => {
  assert.throws(
    () => decryptString('v2:600000:only-three:fields', KEY),
    (err) => err.code === 'CIPHER_FORMAT_INVALID',
  );
  assert.throws(
    () => decryptString(`v2:1:AQEBAQEBAQEBAQEBAQEBAQ==:AgICAgICAgICAgIC:${'A'.repeat(64)}:AwMDAwMDAwMDAwMD:AAAA`, KEY),
    (err) => err.code === 'CIPHER_FORMAT_INVALID',
  );
});

test('cipher: an unknown version is an explicit error, not garbage', () => {
  assert.throws(
    () => decryptString('v99:U2FsdGVkX1+whatever', KEY),
    (err) => err.code === 'CIPHER_VERSION_UNSUPPORTED' && /v99/.test(err.message),
  );
});

test('cipher: rotation re-wraps the data key and leaves the payload bytes alone', () => {
  // The whole point of the DEK/KEK split: master-key rotation must not rewrite
  // (or re-encrypt) potentially large files.
  const before = encryptString('{"x":1}', KEY);
  const after = rewrapString(before, KEY, 'new-master-key');

  const b = before.split(':');
  const a = after.split(':');
  assert.equal(a.length, 7);
  assert.equal(a[5], b[5], 'IV must survive rotation');
  assert.equal(a[6], b[6], 'payload ciphertext must be byte-identical');
  assert.notEqual(a[2], b[2], 'salt must be fresh');
  assert.notEqual(a[4], b[4], 'wrapped DEK must change');

  assert.equal(decryptString(after, 'new-master-key'), '{"x":1}');
  assert.throws(
    () => decryptString(after, KEY),
    (err) => err.code === 'CIPHER_INTEGRITY_FAILED',
  );
});

test('cipher: rotation upgrades a legacy envelope to v2', () => {
  const legacy = CryptoJS.AES.encrypt('{"old":true}', KEY).toString();
  const upgraded = rewrapString(legacy, KEY, 'new-master-key');
  assert.equal(cipherVersionOf(upgraded), 2);
  assert.equal(decryptString(upgraded, 'new-master-key'), '{"old":true}');
});

test('cipher: non-string input is rejected', () => {
  assert.throws(() => decryptString(null, KEY), (err) => err.code === 'CIPHER_INPUT_INVALID');
});

test('cipher: encrypt refuses an empty key', () => {
  assert.throws(() => encryptString('x', ''), /Master key not set/);
});
