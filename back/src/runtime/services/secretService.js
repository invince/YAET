const CryptoJS = require("crypto-js");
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

  async decrypt(data) {
    return decrypt(data, this.keyring);
  }
}

async function decrypt(data, keyring) {
  const k = keyring || defaultKeyring();
  const { service, account } = getKeytarIdentity();
  const password = await k.get(service, account);
  if (!password) {
    throw new Error('Master key not found');
  }
  const bytes = CryptoJS.AES.decrypt(data, password);
  return bytes.toString(CryptoJS.enc.Utf8);
}

module.exports = { SecurityService, decrypt };
