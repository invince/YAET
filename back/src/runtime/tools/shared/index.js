/**
 * Shared agent tools — the single source of truth for MCP, ACP and the built-in
 * AI assistant. Tool files contain schemas/handlers only; they must not import
 * plugins, adapters or host code. Connector factories are injected by the
 * adapter until the plugin contract (Phase 2) provides `runtime.createConnector`.
 */
const { createSSHTools } = require('./ssh');
const { createSCPTools } = require('./scp');
const { createLocalTools } = require('./local');
const { createExecTools } = require('./exec');
const { createKnownHostsTools } = require('./knownHosts');
const { createSessionAttachTools } = require('./session');

/**
 * @param {object} options
 * @param {function} options.getMasterKey
 * @param {object}   [options.log]
 * @param {function} [options.createSshSession] (config) => SSH PTY session
 * @param {function} [options.createScpExplorer] (log, config) => SCP explorer
 * @param {object}   [options.sshPool]
 * @param {object}   [options.sessionOptions] extra createSessionAttachTools options
 */
function createSharedTools(options = {}) {
  const {
    getMasterKey,
    log,
    createSshSession,
    createScpExplorer,
    sshPool,
    sessionOptions = {},
    listProfiles,
  } = options;

  return [
    ...createSSHTools(getMasterKey, createSshSession, sshPool, { listProfiles }),
    ...createSCPTools(getMasterKey, createScpExplorer),
    ...createLocalTools(),
    ...createExecTools(),
    ...createKnownHostsTools(getMasterKey, { createSshSession }),
    ...createSessionAttachTools({
      ...sessionOptions,
      log,
      getMasterKey,
      createSshSession,
    }),
  ];
}

module.exports = { createSharedTools };
