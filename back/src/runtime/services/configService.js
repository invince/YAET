const path = require('path');
const fs = require('fs');
const { getAppConfigPath } = require('./envConfig');

// Env-aware: ~/.yaet in production, ~/.yaet-debug under NODE_ENV=development,
// $YAET_HOME/.yaet for e2e temp dirs. See envConfig.js.
const APP_CONFIG_PATH = getAppConfigPath();
const SETTINGS_JSON = 'settings.json';
const PROFILES_JSON = 'profiles.json';
const SECRETS_JSON = 'secrets.json';
const CLOUD_JSON = 'cloud.json';
const PROXIES_JSON = 'proxies.json';
const TUNNELS_JSON = 'tunnels.json';
const MANIFEST_JSON = 'manifest.json';

class ConfigService {
  constructor(log) {
    this.log = log;
    this.configPath = APP_CONFIG_PATH;
  }

  getConfigPath() {
    return this.configPath;
  }

  /**
   * Read a config file.
   *
   * Crash safety (§4): a `save()` that died mid-write leaves `<file>.tmp` and
   * keeps the previous content as `<file>.bak`. On load we (1) drop the stale
   * temp file, (2) fall back to the backup when the main file is missing or
   * unparsable, and log which one was used.
   */
  async load(jsonFileName, isEncrypted = false) {
    const target = path.join(this.configPath, jsonFileName);
    const tmp = `${target}.tmp`;
    const bak = `${target}.bak`;

    const readOne = async (file) => {
      const raw = await fs.promises.readFile(file, 'utf8');
      return isEncrypted ? raw : JSON.parse(raw);
    };

    if (fs.existsSync(tmp)) {
      this.log.warn(`Discarding incomplete write ${path.basename(tmp)} (previous save was interrupted)`);
      try { fs.unlinkSync(tmp); } catch { /* best effort */ }
    }

    if (fs.existsSync(target)) {
      try {
        return await readOne(target);
      } catch (err) {
        if (!fs.existsSync(bak)) {
          this.log.error('Error reading ' + jsonFileName, err);
          throw err;
        }
        this.log.warn(`${jsonFileName} is unreadable (${err.message}); recovering from ${path.basename(bak)}`);
        return readOne(bak);
      }
    }

    if (fs.existsSync(bak)) {
      this.log.warn(`${jsonFileName} is missing; recovering from ${path.basename(bak)}`);
      return readOne(bak);
    }

    return undefined;
  }

  /**
   * Write a config file atomically.
   *
   * The new content goes to `<file>.tmp` and is renamed over the target, so a
   * crash can never leave a half-written config behind. The previous content is
   * copied to `<file>.bak` first, which is what `load()` recovers from.
   */
  async save(jsonFileName, data, isEncrypted = false) {
    const target = path.join(this.configPath, jsonFileName);
    const tmp = `${target}.tmp`;
    const bak = `${target}.bak`;
    const payload = isEncrypted ? data : JSON.stringify(data, null, 2);

    try {
      await fs.promises.writeFile(tmp, payload, 'utf8');
      try {
        if (fs.existsSync(target)) await fs.promises.copyFile(target, bak);
      } catch (err) {
        this.log.warn(`Could not refresh ${path.basename(bak)}: ${err.message}`);
      }
      await fs.promises.rename(tmp, target);
    } catch (err) {
      this.log.error(`Error writing JSON ${jsonFileName}:`, err);
      throw err;
    }
    this.log.info(`JSON ${jsonFileName} written successfully.`);
  }

  /**
   * Keep a copy of a file right before a schema migration overwrites it:
   * `<file>.bak-schema-<fromVersion>`. Unlike `.bak` (one generation, rotated
   * by every save) this survives the write-back and is named for the shape it
   * holds, so a bad migration can be diagnosed or rolled back by hand.
   */
  async backupBeforeMigration(jsonFileName, fromVersion) {
    const target = path.join(this.configPath, jsonFileName);
    const bak = `${target}.bak-schema-${fromVersion}`;
    try {
      if (fs.existsSync(target)) await fs.promises.copyFile(target, bak);
    } catch (err) {
      this.log.warn(`Could not write schema backup ${path.basename(bak)}: ${err.message}`);
    }
    return bak;
  }

  updateManifest(newConfigSaved) {
    if (!newConfigSaved) {
      this.log.warn('Empty name to update into manifest');
      return;
    }

    const manifestFile = path.join(this.configPath, MANIFEST_JSON);
    if (!fs.existsSync(manifestFile)) {
      const manifest = { data: [newConfigSaved] };
      fs.writeFile(manifestFile, JSON.stringify(manifest, null, 2), 'utf8', (err) => {
        if (err) this.log.error(`Error writing JSON ${MANIFEST_JSON}:`, err);
      });
    } else {
      fs.readFile(manifestFile, 'utf-8', (err, data) => {
        if (!err) {
          const manifest = JSON.parse(data);
          if (!manifest.data) manifest.data = [];
          if (!manifest.data.includes(newConfigSaved)) {
            manifest.data.push(newConfigSaved);
          }
          fs.writeFile(manifestFile, JSON.stringify(manifest, null, 2), 'utf8', (err) => {
            if (err) this.log.error(`Error writing JSON ${MANIFEST_JSON}:`, err);
          });
        }
      });
    }
  }

  hasConfig(configToCheck) {
    return new Promise((resolve) => {
      const manifestFile = path.join(this.configPath, MANIFEST_JSON);
      try {
        if (!fs.existsSync(manifestFile)) {
          fs.writeFile(manifestFile, JSON.stringify({ data: [] }, null, 2), 'utf8', (err) => {
            if (err) this.log.error(`Error writing JSON ${MANIFEST_JSON}:`, err);
            resolve(false);
          });
          return;
        }
        fs.readFile(manifestFile, 'utf-8', (err, data) => {
          if (err) {
            resolve(false);
            return;
          }
          try {
            const manifest = JSON.parse(data);
            resolve(manifest?.data?.includes(configToCheck) || false);
          } catch (parseErr) {
            resolve(false);
          }
        });
      } catch (err) {
        resolve(false);
      }
    });
  }

  getSettings() { return this.load(SETTINGS_JSON); }
  saveSettings(data) { return this.save(SETTINGS_JSON, data); }

  getProfiles() { return this.load(PROFILES_JSON, true); }
  saveProfiles(data) { return this.save(PROFILES_JSON, data, true); }

  getSecrets() { return this.load(SECRETS_JSON, true); }
  saveSecrets(data) { return this.save(SECRETS_JSON, data, true); }

  getCloud() { return this.load(CLOUD_JSON, true); }
  saveCloud(data) { return this.save(CLOUD_JSON, data, true); }

  getProxies() { return this.load(PROXIES_JSON, true); }
  saveProxies(data) { return this.save(PROXIES_JSON, data, true); }

  getTunnels() { return this.load(TUNNELS_JSON, true); }
  saveTunnels(data) { return this.save(TUNNELS_JSON, data, true); }
}

module.exports = { ConfigService, APP_CONFIG_PATH, SETTINGS_JSON, PROFILES_JSON, SECRETS_JSON, CLOUD_JSON, PROXIES_JSON, TUNNELS_JSON };
