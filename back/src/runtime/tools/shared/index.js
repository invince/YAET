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
const { withPolicy } = require('../../policy/withPolicy');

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
 * @param {function} [options.policyAudit]    dispatch audit writer (#276)
 * @param {function} [options.policyApproval] dispatch ask channel (#277)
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
    policyAudit,
    policyApproval,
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

  // One gate for MCP, ACP and the AI's shared-backed tools.
  return withPolicy(tools, {
    origin,
    rules: policyRules,
    env: policyEnv,
    audit: policyAudit,
    approval: policyApproval,
  });
}

module.exports = { createSharedTools };
