/**
 * YAET master key resolution — shared by CLI, MCP/ACP servers and scripts.
 *
 * Resolution order:
 *   1. explicit argument (--master-key / function param)
 *   2. $YAET_MASTER_KEY
 *   3. $YAET_MASTER_KEY_FILE (path to a 0600 file holding the key;
 *      Docker-secrets / systemd LoadCredential friendly)
 *   4. platform keyring (OS keyring on desktop, file fallback headless)
 *
 * Pure JS: the keyring is injected (or the Node implementation is used).
 */
const fs = require('fs');
const { getKeytarIdentity } = require('../services/envConfig');

function readKeyFile(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  // Strip one trailing newline (echo adds it); preserve everything else.
  return raw.replace(/\r?\n$/, '');
}

function defaultKeyring() {
  // Lazy so requiring this module never loads a native keyring backend.
  const { createKeyring } = require('../platform/node');
  return createKeyring(require('../services/envConfig').getAppConfigPath());
}

async function resolveMasterKeyWithSource(explicit, keyring) {
  if (explicit) return { key: explicit, source: 'explicit' };

  if (process.env.YAET_MASTER_KEY) {
    return { key: process.env.YAET_MASTER_KEY, source: 'env:YAET_MASTER_KEY' };
  }

  const keyFile = process.env.YAET_MASTER_KEY_FILE;
  if (keyFile) {
    try {
      return { key: readKeyFile(keyFile), source: `file:${keyFile}` };
    } catch (e) {
      throw new Error(`Cannot read YAET_MASTER_KEY_FILE='${keyFile}': ${e.message}`);
    }
  }

  try {
    const k = keyring || defaultKeyring();
    const { service, account } = getKeytarIdentity();
    const key = await k.get(service, account);
    if (key) return { key, source: 'keyring' };
  } catch (e) {
    // keyring unavailable (headless, no native module) — fall through to error.
  }
  throw new Error(
    'No master key found. Pass --master-key <key> or set YAET_MASTER_KEY / YAET_MASTER_KEY_FILE.'
  );
}

async function resolveMasterKey(explicit, keyring) {
  const { key } = await resolveMasterKeyWithSource(explicit, keyring);
  return key;
}

module.exports = { resolveMasterKey, resolveMasterKeyWithSource, readKeyFile };
