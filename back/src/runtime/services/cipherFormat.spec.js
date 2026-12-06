const test = require('node:test');
const assert = require('node:assert/strict');
const CryptoJS = require('crypto-js');
const {
  CIPHER_VERSION,
  CIPHER_PREFIX,
  cipherVersionOf,
  encryptString,
  decryptString,
} = require('./cipherFormat');

const KEY = 'test-master-key';

test('cipher: legacy unprefixed ciphertext still decrypts as v0', () => {
  const legacy = CryptoJS.AES.encrypt('{"a":1}', KEY).toString();
  assert.ok(!legacy.startsWith('v'));
  assert.equal(cipherVersionOf(legacy), 0);
  assert.equal(decryptString(legacy, KEY), '{"a":1}');
});

test('cipher: new ciphertext carries the version prefix and round-trips', () => {
  const out = encryptString('hello', KEY);
  assert.equal(CIPHER_PREFIX, `v${CIPHER_VERSION}:`);
  assert.ok(out.startsWith(CIPHER_PREFIX));
  assert.equal(cipherVersionOf(out), CIPHER_VERSION);
  assert.equal(decryptString(out, KEY), 'hello');
});

test('cipher: an unknown version is an explicit error, not garbage', () => {
  assert.throws(
    () => decryptString('v99:U2FsdGVkX1+whatever', KEY),
    (err) => err.code === 'CIPHER_VERSION_UNSUPPORTED' && /v99/.test(err.message),
  );
});

test('cipher: non-string input is rejected', () => {
  assert.throws(() => decryptString(null, KEY), (err) => err.code === 'CIPHER_INPUT_INVALID');
});

test('cipher: encrypt refuses an empty key', () => {
  assert.throws(() => encryptString('x', ''), /Master key not set/);
});
