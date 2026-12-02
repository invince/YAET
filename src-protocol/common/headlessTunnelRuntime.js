const {resolveMasterKey} = require('./masterKey');

function emptyRepo(fileName) {
  if (fileName === 'secrets.json') return {secrets: []};
  if (fileName === 'proxies.json') return {proxies: []};
  return {};
}

function requireConfigService() {
  return require('../../src-electron/services/configService');
}

function createHeadlessTunnelService(options = {}) {
  const log = options.log || console;
  const getMasterKey = options.getMasterKey || (() => resolveMasterKey());

  let configService = options.configService || null;
  if (!configService) {
    const {ConfigService} = requireConfigService();
    configService = new ConfigService(log);
  }

  async function decryptRaw(encrypted) {
    if (typeof options.decrypt === 'function') return options.decrypt(encrypted);

    const CryptoJS = require('crypto-js');
    const masterKey = await getMasterKey();
    const decrypted = CryptoJS.AES.decrypt(encrypted, masterKey).toString(CryptoJS.enc.Utf8);
    if (!decrypted) throw new Error('Master key unavailable or config ciphertext invalid');
    return decrypted;
  }

  async function loadRepo(fileName, fallback) {
    let encrypted;
    try {
      encrypted = await configService.load(fileName, true);
    } catch (err) {
      if (err && err.code === 'ENOENT') return fallback;
      throw err;
    }

    if (encrypted == null || encrypted === '') return fallback;

    const decrypted = await decryptRaw(encrypted);
    if (!decrypted) return fallback;

    try {
      return JSON.parse(decrypted);
    } catch (err) {
      throw new Error(`Failed to parse ${fileName}: ${err.message}`);
    }
  }

  let initPromise = null;

  async function ensure() {
    if (!initPromise) {
      initPromise = (async () => {
        const {RuntimeAPI} = options.RuntimeAPI ? {RuntimeAPI: options.RuntimeAPI} : require('../../src-electron/runtime/runtimeAPI');
        const {TunnelService} = options.TunnelService ? {TunnelService: options.TunnelService} : require('../../src-electron/services/tunnelService');
        const constants = requireConfigService();

        const runtime = options.runtime || new RuntimeAPI(log, {
          configService,
          decrypt: decryptRaw,
        });

        if (typeof runtime.setSecretRepo !== 'function' || typeof runtime.setProxyRepo !== 'function') {
          throw new Error('RuntimeAPI must provide setSecretRepo and setProxyRepo');
        }

        const secrets = options.secrets || await loadRepo(constants.SECRETS_JSON, emptyRepo(constants.SECRETS_JSON));
        const proxies = options.proxies || await loadRepo(constants.PROXIES_JSON, emptyRepo(constants.PROXIES_JSON));

        runtime.setSecretRepo(() => secrets);
        runtime.setProxyRepo(() => proxies);

        return new TunnelService(log, {
          runtime,
          broadcast: options.broadcast || (() => {}),
          requestApproval: options.requestApproval || (async () => true),
        });
      })();

      try {
        return await initPromise;
      } catch (err) {
        initPromise = null;
        throw err;
      }
    }

    return initPromise;
  }

  return {
    async list() {
      return (await ensure()).list();
    },
    async start(tunnelId) {
      return (await ensure()).start(tunnelId);
    },
    async stop(tunnelId) {
      return (await ensure()).stop(tunnelId);
    },
    async stopAll() {
      return (await ensure()).stopAll();
    },
  };
}

module.exports = {createHeadlessTunnelService};
