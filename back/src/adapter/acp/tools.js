/**
 * ACP tool set — the same tools the MCP server exposes, built from the same
 * factories.
 *
 * The ACP server used to hand-write ssh_execute/ssh_sudo_execute/local_execute,
 * which drifted from the MCP schemas (and silently lacked yaet_profiles, the
 * scp family and the detached-exec tools, so an ACP-driven agent could not move
 * files or discover profiles at all). One factory list fixes both: a missing or
 * reworded tool now shows up as a parity-test failure instead of a client bug.
 */
const { createConnector } = require('../../runtime/connectors/registry');
// SSH and SCP both come through the connector registry.
const { createSharedTools } = require('../../runtime/tools/shared');

/**
 * @param {object} options
 * @param {function} options.getMasterKey      resolves the YAET master key
 * @param {object}   [options.sshPool]         shared pool; omit to create a private one
 * @param {object}   [options.log]             logger passed to connectors
 * @param {function} [options.createSshSession]  session factory override (tests)
 * @param {function} [options.createLocalSession] local PTY factory for session_attach
 */
function createAcpTools(options = {}) {
  const { getMasterKey, sshPool = null, log = null } = options;
  const createSshSession = options.createSshSession
    || ((config) => createConnector('SSH_TERMINAL', log, config));

  // ssh_execute / ssh_sudo_execute / yaet_profiles — pass the pool so ACP and
  // MCP share connection reuse instead of opening a second one.
  const tools = createSharedTools({
    getMasterKey,
    log,
    createSshSession,
    createScpExplorer: (l, config) => createConnector('SCP_FILE_EXPLORER', l, config),
    sshPool,
    sessionOptions: { createLocalSession: options.createLocalSession },
    origin: options.origin || { caller: 'acp', uiPresent: false },
    policyEnv: options.policyEnv,
    policyRules: options.policyRules,
  });

  const seen = new Set();
  for (const tool of tools) {
    if (seen.has(tool.name)) throw new Error(`Duplicate ACP tool registration: ${tool.name}`);
    seen.add(tool.name);
  }
  return tools;
}

module.exports = { createAcpTools };
