/**
 * Samba/CIFS File Explorer Plugin — Backend Entry (thin wrapper).
 *
 * Shared logic lives in src-electron/utils/fileExplorerBackendFactory.js.
 * Migrated from src-electron/adapter/ipc/file-explorer/sambaHandler.js
 */
const { SambaFileExplorer, splitShareLocation } = require('./samba');
const { registerFileExplorerBackend } = require('../../../back/src/host/electron/utils/fileExplorerBackendFactory');

function fixPath(pathParam) {
  let p = pathParam || '';
  if (p.endsWith('/')) p = p.slice(0, -1);
  if (p.startsWith('/')) p = p.slice(1);
  return p;
}

function sambaConfigResolver(connProfile, { secretId, secretRepo }) {
  const config = {
    share: connProfile.share,
    domain: connProfile.domain || 'WORKGROUP',
    username: connProfile.login || '',
    password: connProfile.password || '',
    port: connProfile.port || 445,
  };
  // The form has no separate host field: SHARE_PATH carries `<host>/<share>`.
  // Keep the raw value (SambaFileExplorer normalizes it) but expose the host
  // separately so proxy connections dial the server, not the share.
  config.host = splitShareLocation(connProfile.share, connProfile.host).host;
  const sid = secretId || connProfile.secretId;
  if ((connProfile.authType === 'secret' || connProfile.authType === 'SECRET' || secretId) && sid) {
    const secrets = typeof secretRepo === 'function' ? secretRepo() : secretRepo;
    if (secrets && secrets.secrets) {
      const secret = secrets.secrets.find(s => s.id === sid);
      if (secret) {
        if (secret.secretType === 'LOGIN_PASSWORD' || secret.secretType === 'login_password') {
          config.username = secret.login;
          config.password = secret.password;
        } else if (secret.secretType === 'PASSWORD_ONLY' || secret.secretType === 'password_only') {
          config.password = secret.password;
          if (secret.login) config.username = secret.login;
        }
      }
    }
  }
  return config;
}

const ID = 'samba-file-explorer';
const PROFILE_TYPES = ['SAMBA_FILE_EXPLORER'];

/** Capability: how to build a SAMBA_FILE_EXPLORER. No Electron, no IPC. */
function createConnector(ctx) {
  return (log, config) => new SambaFileExplorer(log, config);
}

function createRoutes(context) {
  registerFileExplorerBackend(context, {
    proto: 'samba',
    label: 'Samba',
    connectorType: 'SAMBA_FILE_EXPLORER',
    ipcChannel: 'session.fe.samba.register',
    ExplorerClass: SambaFileExplorer,
    defaultPort: 445,
    sockHost: (cfg) => cfg.host,
    configResolver: sambaConfigResolver,
    supportsSearch: false,
    fixPath,
    notFoundMessage: 'Error: connection config not found',
    tempDirName: 'samba-temp-files',
  });
}

module.exports = { id: ID, profileTypes: PROFILE_TYPES, createConnector, createRoutes, configResolver: sambaConfigResolver };
