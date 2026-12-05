/**
 * Built-in AI aliases for the scp_* tools that also exist for MCP/ACP.
 *
 * One name, one schema, one handler (structure doc §6): the implementation is
 * `runtime/tools/shared/scp.js`. The AI only differs in how it reaches the
 * explorer — it already holds a live connector for the profile, so it injects
 * `getExplorer` instead of resolving credentials + master key itself.
 */
const { createSCPTools } = require('../shared/scp');

const SHARED_SCP_NAMES = ['scp_list_files', 'scp_read_file', 'scp_write_file'];

function createScpAliases({ runtime } = {}) {
  if (!runtime || typeof runtime.getConnector !== 'function') {
    throw new Error('createScpAliases requires a runtime with getConnector');
  }
  const getExplorer = async (args) => {
    if (!args || !args.profileId) throw new Error('profileId is required');
    return runtime.getConnector(args.profileId, {});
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
