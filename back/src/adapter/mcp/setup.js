/**
 * Shared MCP registration (B4) — tools + resources + prompts.
 *
 * Used by both entry points (`src-protocol/mcp/index.js` for `yaet mcp` and
 * the `--mcp` block in `src-electron/electronMain.js`) so they can never
 * drift apart.
 */
const { createConnector } = require('../../runtime/connectors/registry');
// SCP is still plugin-loaded; SSH already comes through the connector registry
// (plugins/ssh-terminal declares createConnector, the bootstrap registers it).
const { ScpFileExplorer } = require('../../../../plugins/scp-file-explorer/backend/scp');
const { createSharedTools } = require('../../runtime/tools/shared');
const { createResources } = require('./resources');
const { createPrompts } = require('./prompts');

function registerAll(server, getMasterKey, log, createSession, options = {}) {
  const say = (m) => { if (log) log.info(m); };
  const createSshSession = createSession || ((config) => createConnector('SSH_TERMINAL', log, config));

  for (const tool of createSharedTools({
    getMasterKey,
    log,
    createSshSession,
    createScpExplorer: ScpFileExplorer,
    sessionOptions: { createLocalSession: options.localTerminalSessionFactory || undefined },
  })) {
    server.registerTool(tool.name, tool.description, tool.inputSchema, tool.handler);
    say(`Registered tool: ${tool.name}`);
  }

  for (const r of createResources(getMasterKey)) {
    server.registerResource(r.uri, r.name, r.description, r.handler);
    say(`Registered resource: ${r.uri}`);
  }

  for (const p of createPrompts()) {
    server.registerPrompt(p.name, p.description, p.arguments, p.handler);
    say(`Registered prompt: ${p.name}`);
  }

  return server;
}

module.exports = { registerAll };
