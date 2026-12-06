/**
 * Versioned encryption format (roadmap §4).
 *
 * New ciphertext is written as `v1:<CryptoJS AES envelope>`. Old files have no
 * prefix and are treated as v0 (the raw AES envelope) so they keep decrypting.
 * A `vN:` prefix this build does not know is an explicit error, never garbage.
 */
const CryptoJS = require('crypto-js');

const CIPHER_VERSION = 1;
const CIPHER_PREFIX = `v${CIPHER_VERSION}:`;
const CIPHER_PREFIX_RE = /^v(\d+):/;

function cipherVersionOf(ciphertext) {
  if (typeof ciphertext !== 'string') return null;
  const match = CIPHER_PREFIX_RE.exec(ciphertext);
  return match ? Number(match[1]) : 0;
}

function encryptString(plaintext, key) {
  if (typeof key !== 'string' || key.length === 0) throw new Error('Master key not set');
  const envelope = CryptoJS.AES.encrypt(String(plaintext), key).toString();
  return CIPHER_PREFIX + envelope;
}

function decryptString(ciphertext, key) {
  if (typeof ciphertext !== 'string') {
    const err = new Error('Ciphertext must be a string');
    err.code = 'CIPHER_INPUT_INVALID';
    throw err;
  }
  if (typeof key !== 'string' || key.length === 0) throw new Error('Master key not set');

  const version = cipherVersionOf(ciphertext);
  if (version !== 0 && version !== CIPHER_VERSION) {
    const err = new Error(
      `Unsupported ciphertext version v${version} (this build reads v0 legacy and v${CIPHER_VERSION})`,
    );
    err.code = 'CIPHER_VERSION_UNSUPPORTED';
    throw err;
  }

  const envelope = version === 0 ? ciphertext : ciphertext.slice(CIPHER_PREFIX.length);
  return CryptoJS.AES.decrypt(envelope, key).toString(CryptoJS.enc.Utf8);
}

module.exports = {
  CIPHER_VERSION,
  CIPHER_PREFIX,
  cipherVersionOf,
  encryptString,
  decryptString,
};
