#!/usr/bin/env node
const { ACPServer } = require('./server');
const { createAcpTools } = require('./tools');
const { Logger } = require('../../runtime/platform/logger');
const { createConnector } = require('../../runtime/connectors/registry');
const { bootstrapPlugins } = require('../../host/plugins/loader');
const { resolveMasterKey } = require('../../runtime/credentials/masterKey');
const { createSshPool } = require('../../runtime/session/sshPool');
const { PolicyStore, policyContextFor } = require('../../runtime/policy/policyConfig');

const log = new Logger('acp-server');

// #339: same host-survival floor as the MCP entry - a plugin runtime
// rejection is logged and the server keeps serving tools/call.
process.on('unhandledRejection', (reason) => {
  log.error(`unhandledRejection (kept serving): ${(reason && reason.message) || reason}`);
});
process.on('uncaughtException', (err) => {
  log.error(`uncaughtException (kept serving): ${err && err.message}`);
});

async function main() {
  const getMasterKey = async () => resolveMasterKey();

  // Headless entry is the composition root: register the plugin connectors
  // (SSH today, the rest as they migrate) before any session is built.
  const boot = bootstrapPlugins({ ctx: { logger: log }, routes: false });
  log.info(`Connector plugins registered: ${boot.registered.join(', ') || 'none'}`);

  const createSshSession = (config) => createConnector('SSH_TERMINAL', log, config);
  const sshPool = createSshPool({ createSession: createSshSession });

  const server = new ACPServer({
    name: 'YAET ACP Server',
    version: '5.0.0',
  });

  // Same factories as the MCP server (see ./tools.js) so the two protocol
  // surfaces cannot drift apart again — ACP used to hand-write three tools and
  // silently lacked yaet_profiles, the scp family and detached exec.
  const tools = createAcpTools({
    getMasterKey,
    sshPool,
    log,
    createSshSession,
  });

  // Same declarative policy as MCP and the built-in chat (see mcp/index.js).
  const policyStore = new PolicyStore({ log });
  await policyStore.load();
  Object.assign(server.policyContext, policyContextFor(policyStore));

  for (const tool of tools) {
    server.registerTool(tool.name, tool.description, tool.inputSchema, tool.handler);
  }
  log.info(`Registered ${tools.length} ACP tools`);

  log.info('Starting ACP server (stdio)...');
  server.runStdio().then(() => process.exit(0)).catch(err => {
    log.error('ACP server error: ' + err.message);
    process.exit(1);
  });
}

main().catch((err) => {
  log.error(`ACP server failed to start: ${err.message}`);
  process.exit(1);
});
