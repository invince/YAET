/**
 * SFTP File Explorer Plugin — Backend Entry (thin wrapper).
 *
 * Shared logic lives in src-electron/utils/fileExplorerBackendFactory.js.
 */
const { SftpFileExplorer } = require('./sftp');
const { registerFileExplorerBackend } = require('../../../back/src/host/electron/utils/fileExplorerBackendFactory');

// SFTP paths are POSIX-style concatenations (no path.join normalization).
const concatPath = (dir, name) => `${dir || ''}${name || ''}`;

const ID = 'sftp-file-explorer';
const PROFILE_TYPES = ['SFTP_FILE_EXPLORER'];

/** Capability: how to build a SFTP_FILE_EXPLORER. No Electron, no IPC. */
function createConnector(ctx) {
  return (log, config) => new SftpFileExplorer(log, config);
}

function createRoutes(context) {
  registerFileExplorerBackend(context, {
    proto: 'sftp',
    label: 'SFTP',
    connectorType: 'SFTP_FILE_EXPLORER',
    ipcChannel: 'session.fe.sftp.register',
    ExplorerClass: SftpFileExplorer,
    defaultPort: 22,
    sockHost: (cfg) => cfg.host,
    enableBulkDownload: true,
    joinPath: concatPath,
    buildUploadPath: concatPath,
    openUploadViaStream: true,
    tempDirName: 'sftp-temp-files',
  });
}

/** Deprecated alias for the current pluginHost path. */
function register(context) {
  return createRoutes(context);
}

module.exports = { id: ID, profileTypes: PROFILE_TYPES, createConnector, createRoutes, register };
