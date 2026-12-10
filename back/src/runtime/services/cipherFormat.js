/**
 * Versioned encryption format — the only place in YAET that touches a cipher.
 *
 * Envelope versions, all readable, newest written:
 *
 *   v0  <base64 "Salted__"+salt+AES-CBC>      legacy CryptoJS output, no prefix
 *   v1  v1:<base64 CryptoJS envelope>          same cipher, version-tagged (#299)
 *   v2  v2:<iter>:<salt>:<wrapIv>:<wrappedDek>:<iv>:<body>   AES-256-GCM (#305)
 *
 * v2 is a DEK/KEK envelope: a random 32-byte data key encrypts the payload with
 * AES-256-GCM, and that data key is itself wrapped with a key derived from the
 * master key (PBKDF2-HMAC-SHA256). Two consequences that matter:
 *
 *   - every byte is authenticated (GCM tag), so tampering is an error, not garbage
 *   - rotating the master key only re-wraps the data key; the payload is untouched
 *     (`rewrapString`), which is why rotation no longer rewrites file bodies
 *
 * An unknown version is an explicit `CIPHER_VERSION_UNSUPPORTED`: guessing at a
 * format we do not know is how data gets destroyed quietly.
 */
const crypto = require('node:crypto');
const CryptoJS = require('crypto-js');

const CIPHER_VERSION = 2;
const CIPHER_PREFIX = `v${CIPHER_VERSION}:`;
const CIPHER_PREFIX_RE = /^v(\d+):/;

/** PBKDF2-HMAC-SHA256 rounds for v2. ~57 ms per derivation on a GB10 core. */
const KDF_ITERATIONS = 600000;
const KDF_MIN_ITERATIONS = 100000;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const DEK_BYTES = 32;
const TAG_BYTES = 16;

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function cipherVersionOf(ciphertext) {
  if (typeof ciphertext !== 'string') return null;
  const match = CIPHER_PREFIX_RE.exec(ciphertext);
  return match ? Number(match[1]) : 0;
}

// ── legacy (v0 / v1): passphrase straight into CryptoJS AES-CBC ──────────────

function encryptLegacy(plaintext, key) {
  return CryptoJS.AES.encrypt(String(plaintext), key).toString();
}

function decryptLegacy(envelope, key) {
  const text = CryptoJS.AES.decrypt(envelope, key).toString(CryptoJS.enc.Utf8);
  if (!text) {
    throw fail('CIPHER_INTEGRITY_FAILED', 'Ciphertext could not be decrypted (wrong key or damaged envelope)');
  }
  return text;
}

// ── v2: DEK/KEK with AES-256-GCM ────────────────────────────────────────────

function deriveKek(key, salt, iterations) {
  return crypto.pbkdf2Sync(Buffer.from(key, 'utf8'), salt, iterations, DEK_BYTES, 'sha256');
}

function seal(key, iv, plaintext) {
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([body, cipher.getAuthTag()]);
}

function open(key, iv, sealed) {
  if (sealed.length < TAG_BYTES) throw fail('CIPHER_FORMAT_INVALID', 'Sealed payload is too short');
  const body = sealed.subarray(0, sealed.length - TAG_BYTES);
  const tag = sealed.subarray(sealed.length - TAG_BYTES);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(body), decipher.final()]);
  } catch {
    throw fail('CIPHER_INTEGRITY_FAILED', 'Ciphertext failed its integrity check (wrong key or tampering)');
  }
}

function requiredKey(key) {
  if (typeof key !== 'string' || key.length === 0) throw new Error('Master key not set');
}

function encryptV2(plaintext, key) {
  requiredKey(key);
  const salt = crypto.randomBytes(SALT_BYTES);
  const wrapIv = crypto.randomBytes(IV_BYTES);
  const iv = crypto.randomBytes(IV_BYTES);
  const dek = crypto.randomBytes(DEK_BYTES);

  const kek = deriveKek(key, salt, KDF_ITERATIONS);
  const wrapped = seal(kek, wrapIv, dek);
  const body = seal(dek, iv, Buffer.from(String(plaintext), 'utf8'));

  return [
    'v2',
    String(KDF_ITERATIONS),
    salt.toString('base64'),
    wrapIv.toString('base64'),
    wrapped.toString('base64'),
    iv.toString('base64'),
    body.toString('base64'),
  ].join(':');
}

/** Parse a v2 envelope. Structural problems are CIPHER_FORMAT_INVALID. */
function parseV2(ciphertext) {
  const parts = ciphertext.split(':');
  if (parts.length !== 7) {
    throw fail('CIPHER_FORMAT_INVALID', `v2 envelope must have 7 fields, got ${parts.length}`);
  }
  const [, iterText, salt, wrapIv, wrapped, iv, body] = parts;
  const iterations = Number(iterText);
  if (!Number.isInteger(iterations) || iterations < KDF_MIN_ITERATIONS) {
    throw fail('CIPHER_FORMAT_INVALID', `v2 envelope has an unusable KDF iteration count: ${iterText}`);
  }
  const decoded = {
    iterations,
    salt: Buffer.from(salt, 'base64'),
    wrapIv: Buffer.from(wrapIv, 'base64'),
    wrapped: Buffer.from(wrapped, 'base64'),
    iv: Buffer.from(iv, 'base64'),
    body: Buffer.from(body, 'base64'),
  };
  if (decoded.salt.length !== SALT_BYTES || decoded.wrapIv.length !== IV_BYTES || decoded.iv.length !== IV_BYTES) {
    throw fail('CIPHER_FORMAT_INVALID', 'v2 envelope has an invalid salt or IV length');
  }
  return { fields: { iterations, salt, wrapIv, wrapped, iv, body }, decoded };
}

function dekFor(key, parsed) {
  requiredKey(key);
  const kek = deriveKek(key, parsed.decoded.salt, parsed.decoded.iterations);
  const dek = open(kek, parsed.decoded.wrapIv, parsed.decoded.wrapped);
  if (dek.length !== DEK_BYTES) throw fail('CIPHER_FORMAT_INVALID', 'v2 wrapped key has the wrong length');
  return dek;
}

function decryptV2(ciphertext, key) {
  const parsed = parseV2(ciphertext);
  const dek = dekFor(key, parsed);
  return open(dek, parsed.decoded.iv, parsed.decoded.body).toString('utf8');
}

/**
 * Re-wrap the data key under a new master key, leaving the payload byte-for-byte
 * identical. This is the cheap rotation: two PBKDF2 derivations per file, and the
 * cost does not grow with file size.
 *
 * v0/v1 envelopes have no data key to re-wrap, so they are decrypted and written
 * back as v2 — the one-way upgrade path.
 */
function rewrapString(ciphertext, oldKey, newKey) {
  requiredKey(newKey);
  const version = cipherVersionOf(ciphertext);
  if (version === 0 || version === 1) return encryptV2(decryptString(ciphertext, oldKey), newKey);
  if (version !== 2) {
    throw fail('CIPHER_VERSION_UNSUPPORTED', `Unsupported ciphertext version v${version}`);
  }
  const parsed = parseV2(ciphertext);
  const dek = dekFor(oldKey, parsed);

  const salt = crypto.randomBytes(SALT_BYTES);
  const wrapIv = crypto.randomBytes(IV_BYTES);
  const kek = deriveKek(newKey, salt, KDF_ITERATIONS);
  return [
    'v2',
    String(KDF_ITERATIONS),
    salt.toString('base64'),
    wrapIv.toString('base64'),
    seal(kek, wrapIv, dek).toString('base64'),
    parsed.fields.iv,
    parsed.fields.body,
  ].join(':');
}

/** Structural check without touching the key: used by status/UI and doctor. */
function inspectEnvelope(ciphertext) {
  const version = cipherVersionOf(ciphertext);
  try {
    if (version === 2) parseV2(ciphertext);
    return { version, valid: true };
  } catch (err) {
    return { version, valid: false, error: err.code || err.message };
  }
}

// ── public surface ──────────────────────────────────────────────────────────

function encryptString(plaintext, key) {
  return encryptV2(plaintext, key);
}

function decryptString(ciphertext, key) {
  if (typeof ciphertext !== 'string') {
    throw fail('CIPHER_INPUT_INVALID', 'Ciphertext must be a string');
  }
  const version = cipherVersionOf(ciphertext);
  switch (version) {
    case 0:
      requiredKey(key);
      return decryptLegacy(ciphertext, key);
    case 1:
      requiredKey(key);
      return decryptLegacy(ciphertext.slice('v1:'.length), key);
    case 2:
      return decryptV2(ciphertext, key);
    default:
      throw fail(
        'CIPHER_VERSION_UNSUPPORTED',
        `Unsupported ciphertext version v${version} (this build reads v0, v1 and v2)`,
      );
  }
}

module.exports = {
  CIPHER_VERSION,
  CIPHER_PREFIX,
  KDF_ITERATIONS,
  cipherVersionOf,
  inspectEnvelope,
  encryptString,
  decryptString,
  rewrapString,
  // exported for deterministic vectors and structural checks in tests
  _private: { encryptLegacy, encryptV2, parseV2, seal, open, deriveKek },
};
