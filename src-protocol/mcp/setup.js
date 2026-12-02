/**
 * Shared MCP registration (B4) — tools + resources + prompts.
 *
 * Used by both entry points (`src-protocol/mcp/index.js` for `yaet mcp` and
 * the `--mcp` block in `src-electron/electronMain.js`) so they can never
 * drift apart.
 */
const { createSSHTools } = require('./tools/ssh');
const { createSCPTools } = require('./tools/scp');
const { createLocalTools } = require('./tools/local');
const { createExecTools } = require('../common/execDetached');
const { createKnownHostsTools } = require('./tools/knownHosts');
const { createTunnelTools } = require('./tools/tunnel');
const { createSessionAttachTools } = require('../common/sessionAttach');
const { createResources } = require('./resources');
const { createPrompts } = require('./prompts');

function resolveTunnelService(options = {}) {
  if (!options || typeof options !== 'object') return null;
  if (typeof options.tunnelService === 'function') return options.tunnelService();
  return options.tunnelService || (options.services && options.services.tunnelService) || null;
}

function registerAll(server, getMasterKey, log, createSession, options = {}) {
  const say = (m) => { if (log) log.info(m); };
  const tunnelService = resolveTunnelService(options);

  for (const tool of [
    ...createSSHTools(getMasterKey, createSession),
    ...createSCPTools(getMasterKey),
    ...createLocalTools(),
    ...createExecTools(),
    ...createKnownHostsTools(getMasterKey),
    ...createTunnelTools(tunnelService),
    ...createSessionAttachTools({
      log,
      getMasterKey,
      createSshSession: createSession || undefined,
      createLocalSession: options.localTerminalSessionFactory || undefined,
    }),
  ]) {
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
