/**
 * YAET Profile/Secret Resolution Module
 * Wraps credentialResolver with the injected platform keyring as master key source.
 * Used by RuntimeAPI (both Electron main and headless adapters).
 */
const { resolveConfig, listSSHProfiles } = require('../credentials/credentialResolver');

const { getKeytarIdentity } = require('./envConfig');

function defaultKeyring() {
  // Lazy so requiring this module never loads a native keyring backend.
  const { createKeyring } = require('../platform/node');
  return createKeyring(require('./envConfig').getAppConfigPath());
}

class ProfileService {
  /**
   * @param {Object} log
   * @param {Object} [keyring] - platform.keyring; defaults to the Node impl.
   */
  constructor(log, keyring) {
    this.log = log;
    this.keyring = keyring || defaultKeyring();
  }

  async _getMasterKey() {
    const { service, account } = getKeytarIdentity();
    const key = await this.keyring.get(service, account);
    if (!key) throw new Error('YAET master key not found in keyring');
    return key;
  }

  async resolveSSHConfigByName(profileName) {
    return resolveConfig({ profileName }, () => this._getMasterKey());
  }

  async resolveSSHConfigById(profileId) {
    return resolveConfig({ profileId }, () => this._getMasterKey());
  }

  async listSSHProfiles() {
    return listSSHProfiles(() => this._getMasterKey());
  }

  async resolveSCPConfig(profileName) {
    return this.resolveSSHConfigByName(profileName);
  }
}

module.exports = { ProfileService };
