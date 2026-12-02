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
const { SshTerminalSession } = require('../../plugins/ssh-terminal/backend/ssh.connector');
const { createSSHTools } = require('../mcp/tools/ssh');
const { createSCPTools } = require('../mcp/tools/scp');
const { createLocalTools } = require('../mcp/tools/local');
const { createExecTools } = require('../common/execDetached');
const { createKnownHostsTools } = require('../mcp/tools/knownHosts');
const { createTunnelTools } = require('../mcp/tools/tunnel');
const { createSessionAttachTools } = require('../common/sessionAttach');

/**
 * @param {object} options
 * @param {function} options.getMasterKey      resolves the YAET master key
 * @param {object}   [options.sshPool]         shared pool; omit to create a private one
 * @param {object}   [options.log]             logger passed to connectors
 * @param {object}   [options.tunnelService]   tunnel runtime (null = tools report RUNTIME_UNAVAILABLE)
 * @param {function} [options.createSshSession]  session factory override (tests)
 * @param {function} [options.createLocalSession] local PTY factory for session_attach
 */
function createAcpTools(options = {}) {
  const { getMasterKey, sshPool = null, log = null, tunnelService = null } = options;
  const createSshSession = options.createSshSession
    || ((config) => new SshTerminalSession(log, config));

  const tools = [
    // ssh_execute / ssh_sudo_execute / yaet_profiles — pass the pool so ACP and
    // MCP share connection reuse instead of opening a second one.
    ...createSSHTools(getMasterKey, createSshSession, sshPool),
    ...createSCPTools(getMasterKey),
    ...createLocalTools(),
    ...createExecTools(),
    ...createKnownHostsTools(getMasterKey),
    ...createTunnelTools(tunnelService),
    ...createSessionAttachTools({
      log,
      getMasterKey,
      createSshSession,
      createLocalSession: options.createLocalSession,
    }),
  ];

  const seen = new Set();
  for (const tool of tools) {
    if (seen.has(tool.name)) throw new Error(`Duplicate ACP tool registration: ${tool.name}`);
    seen.add(tool.name);
  }
  return tools;
}

module.exports = { createAcpTools };
