/**
 * Built-in AI aliases for the scp_* tools that also exist for MCP/ACP.
 *
 * One name, one schema, one handler (structure doc §6): the implementation is
 * `runtime/tools/shared/scp.js`. The AI only differs in how it reaches the
 * explorer — it already holds a live connector for the profile, so it asks the
 * connector op for it and injects `getExplorer` instead of resolving
 * credentials + master key itself.
 */
const { createSCPTools } = require('../shared/scp');

const SHARED_SCP_NAMES = ['scp_list_files', 'scp_read_file', 'scp_write_file'];

function createScpAliases({ connectors } = {}) {
  if (!connectors || typeof connectors.resolve !== 'function') {
    throw new Error('createScpAliases requires a connectors op with resolve()');
  }
  const getExplorer = async (args) => {
    if (!args || !args.profileId) throw new Error('profileId is required');
    return connectors.resolve(args.profileId);
  };

  const tools = createSCPTools(
    undefined, // getMasterKey — never used: getExplorer is injected below
    () => { throw new Error('scp explorer factory must be injected for AI tools'); },
    { getExplorer },
  );
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool.handler]));

  return Object.fromEntries(SHARED_SCP_NAMES.map((name) => [name, (args) => byName[name](args)]));
}

module.exports = { createScpAliases, SHARED_SCP_NAMES };
