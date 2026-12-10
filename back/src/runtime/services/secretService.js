const { encryptString, decryptString } = require("./cipherFormat");
const { getKeytarIdentity } = require("./envConfig");

// Env-aware: production keyring identity, or an isolated debug identity under
// NODE_ENV=development so local testing never touches the production key.
function defaultKeyring() {
  // Lazy so requiring this module never loads a native keyring backend.
  const { createKeyring } = require('../platform/node');
  return createKeyring(require('./envConfig').getAppConfigPath());
}

class SecurityService {
  /**
   * @param {Object} log
   * @param {Object} [keyring] - platform.keyring; defaults to the Node impl.
   */
  constructor(log, keyring) {
    this.log = log;
    this.keyring = keyring || defaultKeyring();
  }

  async save(password) {
    const { service, account } = getKeytarIdentity();
    await this.keyring.set(service, account, password);
  }

  async get() {
    const { service, account } = getKeytarIdentity();
    return this.keyring.get(service, account);
  }

  async delete() {
    const { service, account } = getKeytarIdentity();
    await this.keyring.delete(service, account);
  }

  async encrypt(data) {
    return encrypt(data, this.keyring);
  }

  async decrypt(data) {
    return decrypt(data, this.keyring);
  }
}

async function masterKey(keyring) {
  const k = keyring || defaultKeyring();
  const { service, account } = getKeytarIdentity();
  const password = await k.get(service, account);
  if (!password) {
    throw new Error('Master key not found');
  }
  return password;
}

async function encrypt(data, keyring) {
  return encryptString(data, await masterKey(keyring));
}

async function decrypt(data, keyring) {
  return decryptString(data, await masterKey(keyring));
}

module.exports = { SecurityService, decrypt, encrypt };
