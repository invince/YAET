/**
 * Security ops — master-key lifecycle and re-encryption, shared by IPC and CLI.
 * The key never leaves this layer; callers only get boolean/structured results.
 */
const CryptoJS = require('crypto-js');
const {
  PROFILES_JSON,
  SECRETS_JSON,
  PROXIES_JSON,
  CLOUD_JSON,
} = require('../services/configService');

const ENCRYPTED_FILES = [PROFILES_JSON, SECRETS_JSON, PROXIES_JSON, CLOUD_JSON];

// Convert Maps to plain objects recursively before JSON.stringify.
// Renderer class instances may cross IPC as structured-cloned plain objects
// holding real Maps; a bare JSON.stringify would turn every Map into {}.
function serializeForEncrypt(value) {
  if (value instanceof Map) {
    const obj = {};
    for (const [k, v] of value) obj[k] = serializeForEncrypt(v);
    return obj;
  }
  if (Array.isArray(value)) return value.map(serializeForEncrypt);
  if (value && typeof value === 'object') {
    const obj = {};
    for (const [k, v] of Object.entries(value)) obj[k] = serializeForEncrypt(v);
    return obj;
  }
  return value;
}

// Constant-time string comparison.
function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return result === 0;
}

function createSecurityOps({ log, securityService, configService }) {
  async function save(password) {
    await securityService.save(password);
  }

  async function exists() {
    const key = await securityService.get();
    return !!(key && key.length > 0);
  }

  async function remove() {
    await securityService.delete();
  }

  async function match(input) {
    const stored = await securityService.get();
    if (!stored) return false;
    return timingSafeEqual(input, stored);
  }

  /**
   * Atomic master-key change with full re-encrypt.
   * Never switch the keyring to the new key while disk files are still encrypted
   * with the old key. If any step fails, nothing is changed.
   */
  async function change({ oldPassword, newPassword }) {
    const oldKey = await securityService.get();
    if (!oldKey) return { ok: false, reason: 'no-key' };
    if (typeof oldPassword !== 'string' || !timingSafeEqual(oldPassword, oldKey)) {
      return { ok: false, reason: 'mismatch' };
    }
    if (typeof newPassword !== 'string' || newPassword.length === 0) {
      return { ok: false, reason: 'empty-new' };
    }

    const plain = {};
    for (const file of ENCRYPTED_FILES) {
      try {
        const ct = await configService.load(file, true);
        if (ct === undefined) continue;
        const bytes = CryptoJS.AES.decrypt(ct, oldKey);
        const json = bytes.toString(CryptoJS.enc.Utf8);
        if (!json) {
          log.error(`masterkey.change: ${file} failed to decrypt with old key; aborting.`);
          return { ok: false, reason: 'decrypt-failed', file };
        }
        plain[file] = json;
      } catch (err) {
        log.error(`masterkey.change: reading/decrypting ${file} failed: ${err.message}`);
        return { ok: false, reason: 'decrypt-failed', file };
      }
    }

    await securityService.save(newPassword);
    for (const file of ENCRYPTED_FILES) {
      const json = plain[file];
      if (json === undefined) continue;
      const reEncrypted = CryptoJS.AES.encrypt(json, newPassword).toString();
      await configService.save(file, reEncrypted, true);
    }

    log.info('master key changed + all encrypted settings re-encrypted in main process');
    return { ok: true };
  }

  async function encrypt(plaintext) {
    const key = await securityService.get();
    if (!key) throw new Error('Master key not set');
    const json = typeof plaintext === 'string'
      ? plaintext
      : JSON.stringify(serializeForEncrypt(plaintext), null, 2);
    return CryptoJS.AES.encrypt(json, key).toString();
  }

  async function decrypt(ciphertext) {
    const key = await securityService.get();
    if (!key) throw new Error('Master key not set');
    const bytes = CryptoJS.AES.decrypt(ciphertext, key);
    return bytes.toString(CryptoJS.enc.Utf8);
  }

  return { save, exists, remove, match, change, encrypt, decrypt };
}

module.exports = { createSecurityOps, timingSafeEqual, serializeForEncrypt };
