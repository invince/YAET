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
 * @param {object}   options.origin           policy origin {caller, uiPresent, chatSessionId}
 * @param {object}   [options.policyEnv]      extra policy env (downloadDir, commandRules…)
 * @param {array}    [options.policyRules]    override the default rule set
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
    origin,
    policyEnv,
    policyRules,
  } = options;

  const tools = [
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

  // No policy/audit here: the lifecycle belongs to the dispatch point that
  // consumes these tools (adapter/mcp, adapter/acp, adapter/ai's executeTool),
  // which calls execution/toolRunner.runTool(). Tools stay schema + handler.
  void origin; void policyRules; void policyEnv;
  return tools;
}

module.exports = { createSharedTools };