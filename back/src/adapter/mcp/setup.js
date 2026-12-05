/**
 * Shared MCP registration (B4) — tools + resources + prompts.
 *
 * Used by both entry points (`src-protocol/mcp/index.js` for `yaet mcp` and
 * the `--mcp` block in `src-electron/electronMain.js`) so they can never
 * drift apart.
 */
const { createConnector } = require('../../runtime/connectors/registry');
// Both SSH and SCP come through the connector registry (the plugins declare
// createConnector; host/plugins/loader.js registers them at startup).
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
    createScpExplorer: (log, config) => createConnector('SCP_FILE_EXPLORER', log, config),
    sessionOptions: { createLocalSession: options.localTerminalSessionFactory || undefined },
    origin: options.origin || { caller: 'mcp', uiPresent: false },
    policyEnv: options.policyEnv,
    policyRules: options.policyRules,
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
