/**
 * Security ops — master-key lifecycle and re-encryption, shared by IPC and CLI.
 * The key never leaves this layer; callers only get boolean/structured results.
 */
const {
  encryptString, decryptString, rewrapString, cipherVersionOf, inspectEnvelope, CIPHER_VERSION,
} = require('../services/cipherFormat');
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

    // Pass 1: prove every file opens with the old key before touching any of
    // them. A rotation that half-succeeds leaves the user with files nobody can
    // read, so nothing is written until the whole set has been verified.
    const ciphertexts = {};
    for (const file of ENCRYPTED_FILES) {
      try {
        const ct = await configService.load(file, true);
        if (ct === undefined) continue;
        const json = decryptString(ct, oldKey);
        if (!json) {
          log.error(`masterkey.change: ${file} failed to decrypt with old key; aborting.`);
          return { ok: false, reason: 'decrypt-failed', file };
        }
        ciphertexts[file] = ct;
      } catch (err) {
        log.error(`masterkey.change: reading/decrypting ${file} failed: ${err.message}`);
        return { ok: false, reason: 'decrypt-failed', file };
      }
    }

    await securityService.save(newPassword);

    // Pass 2: v2 envelopes keep the payload and only re-wrap its data key, so
    // rotation costs two KDF runs per file regardless of file size. Legacy v0/v1
    // envelopes have no data key, so they are upgraded to v2 in the same pass.
    for (const file of ENCRYPTED_FILES) {
      const ct = ciphertexts[file];
      if (ct === undefined) continue;
      const rewrapped = rewrapString(ct, oldKey, newPassword);
      // Read-back check: a rotation that cannot be decrypted with the new key
      // must not be committed to disk.
      try {
        decryptString(rewrapped, newPassword);
      } catch (err) {
        log.error(`masterkey.change: ${file} failed its read-back check: ${err.message}`);
        return { ok: false, reason: 'rewrap-failed', file };
      }
      await configService.save(file, rewrapped, true);
    }

    log.info('master key changed + all encrypted settings re-wrapped in main process');
    return { ok: true };
  }

  /**
   * Which envelope each encrypted store is in. The renderer uses this to decide
   * whether to offer an upgrade; `doctor` and the CLI use the same numbers.
   */
  async function cipherStatus() {
    const files = [];
    for (const file of ENCRYPTED_FILES) {
      let ct;
      try {
        ct = await configService.load(file, true);
      } catch {
        continue;
      }
      if (typeof ct !== 'string') continue;
      const { version, valid, error } = inspectEnvelope(ct);
      files.push({ file, version, valid, ...(valid ? {} : { error }) });
    }
    // Anything not in the current, structurally valid envelope is worth offering
    // to rewrite — a malformed v2 file shows up here instead of passing as fine.
    const legacy = files.filter((f) => f.version !== CIPHER_VERSION || f.valid === false);
    return { current: CIPHER_VERSION, files, legacy };
  }

  /**
   * Rewrite every legacy store in the current envelope, keeping the master key.
   *
   * Reading v0/v1 already works, so this is about authentication, not access:
   * until a file is rewritten it is CBC without a MAC. Each file is decrypted,
   * re-wrapped, read back, and only then replaced — a failure leaves the original
   * file untouched and is reported per file rather than aborting the batch.
   */
  async function upgradeEnvelopes({ dryRun = false } = {}) {
    const key = await securityService.get();
    if (!key) return { ok: false, reason: 'no-key', current: CIPHER_VERSION, results: [] };

    const results = [];
    for (const file of ENCRYPTED_FILES) {
      let ct;
      try {
        ct = await configService.load(file, true);
      } catch (err) {
        results.push({ file, status: 'unreadable', error: err.message });
        continue;
      }
      if (ct === undefined) continue;
      const version = cipherVersionOf(ct);
      if (version === CIPHER_VERSION && inspectEnvelope(ct).valid) {
        results.push({ file, status: 'current', version });
        continue;
      }
      if (version === CIPHER_VERSION) {
        // Correct version, broken structure: rewriting it would need the key and
        // would still fail. Report and leave it for a human.
        results.push({ file, status: 'unreadable', error: inspectEnvelope(ct).error });
        continue;
      }
      try {
        const rewrapped = rewrapString(ct, key, key);
        decryptString(rewrapped, key); // read-back: never trade a readable file for a broken one
        if (!dryRun) await configService.save(file, rewrapped, true);
        results.push({ file, status: dryRun ? 'upgradable' : 'upgraded', from: version, to: CIPHER_VERSION });
      } catch (err) {
        results.push({ file, status: 'failed', error: err.code || err.message });
      }
    }
    const ok = results.every((r) => r.status !== 'failed' && r.status !== 'unreadable');
    if (!dryRun && ok) log.info(`cipher upgrade: ${results.filter((r) => r.status === 'upgraded').length} store(s) rewritten as v${CIPHER_VERSION}`);
    return { ok, current: CIPHER_VERSION, results };
  }

  async function encrypt(plaintext) {
    const key = await securityService.get();
    if (!key) throw new Error('Master key not set');
    const json = typeof plaintext === 'string'
      ? plaintext
      : JSON.stringify(serializeForEncrypt(plaintext), null, 2);
    return encryptString(json, key);
  }

  async function decrypt(ciphertext) {
    const key = await securityService.get();
    if (!key) throw new Error('Master key not set');
    return decryptString(ciphertext, key);
  }

  return { save, exists, remove, match, change, encrypt, decrypt, cipherStatus, upgradeEnvelopes };
}

module.exports = { createSecurityOps, timingSafeEqual, serializeForEncrypt, ENCRYPTED_FILES };
