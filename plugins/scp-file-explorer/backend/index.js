/**
 * SCP/SFTP File Explorer Plugin — Backend Entry (final shape).
 *
 * Contract (2027 structure doc, Phase 2) — same shape as ssh-terminal:
 *
 *   module.exports = {
 *     id: 'scp-file-explorer',
 *     profileTypes: ['SCP_FILE_EXPLORER'],
 *     createConnector(ctx) -> (log, config) => ScpFileExplorer,  // capability
 *     createRoutes(ctx)    -> registers the file-explorer IPC,   // transport
 *   }
 *
 * `createConnector` is registered by host/plugins/loader.js, so the MCP/ACP
 * adapters build explorers through runtime/connectors/registry instead of
 * requiring this file.
 */
const { ScpFileExplorer } = require('./scp');
const { registerFileExplorerBackend } = require('../../../back/src/host/electron/utils/fileExplorerBackendFactory');

const ID = 'scp-file-explorer';
const PROFILE_TYPES = ['SCP_FILE_EXPLORER'];

// SCP paths are POSIX-style concatenations (no path.join normalization).
const concatPath = (dir, name) => `${dir || ''}${name || ''}`;

/** Capability: how to build an SCP explorer. No Electron, no IPC. */
function createConnector(_ctx) {
  return (log, config) => new ScpFileExplorer(log, config);
}

/** Transport: the file-explorer IPC channels. */
function createRoutes(context) {
  registerFileExplorerBackend(context, {
    proto: 'scp',
    label: 'SCP',
    connectorType: 'SCP_FILE_EXPLORER',
    ipcChannel: 'session.fe.scp.register',
    ExplorerClass: ScpFileExplorer,
    defaultPort: 22,
    sockHost: (cfg) => cfg.host,
    enableBulkDownload: true,
    joinPath: concatPath,
    buildUploadPath: concatPath,
    openUploadViaStream: true,
    tempDirName: 'scp-temp-files',
  });
}

/** Deprecated alias for the current pluginHost path. */
function register(context) {
  return createRoutes(context);
}

module.exports = { id: ID, profileTypes: PROFILE_TYPES, createConnector, createRoutes, register };
