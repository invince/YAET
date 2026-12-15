#!/usr/bin/env node
const { MCPServer } = require('./server');
const { registerAll } = require('./setup');
const { PolicyStore, policyContextFor } = require('../../runtime/policy/policyConfig');
const { resolveMasterKey } = require('../../runtime/credentials/masterKey');
const { Logger } = require('../../runtime/platform/logger');
const { bootstrapPlugins } = require('../../host/plugins/loader');

const log = new Logger('mcp-server');

// #339: a plugin runtime failure must become a tool error, never a dead
// server. Session/event paths are hardened at their sources (sessionAttach,
// pluginRuntime host dispatch), but a fire-and-forget promise from plugin
// infrastructure can still reject with nobody awaiting it - record it and
// keep serving instead of letting Node terminate the stdio process.
process.on('unhandledRejection', (reason) => {
  log.error(`unhandledRejection (kept serving): ${(reason && reason.message) || reason}`);
});
process.on('uncaughtException', (err) => {
  log.error(`uncaughtException (kept serving): ${err && err.message}`);
});

function getMasterKey() {
  return resolveMasterKey();
}

async function main() {
  const args = process.argv.slice(2);
  const transport = args.includes('--transport')
    ? args[args.indexOf('--transport') + 1] || 'stdio'
    : 'stdio';

  const server = new MCPServer({
    name: 'YAET MCP Server',
    version: '5.0.0',
  });

  // Composition root for the headless path: register plugin connectors before
  // the tools build any session (no plugin requires inside the adapter).
  const boot = bootstrapPlugins({ ctx: { logger: log }, routes: false });
  log.info(`Connector plugins registered: ${boot.registered.join(', ') || 'none'}`);

  registerAll(server, getMasterKey, log, undefined);

  // ~/.yaet/policy.json is the declarative policy for every agent surface, not
  // just the built-in chat: without this the headless protocols silently ran the
  // builtin table while the file claimed otherwise. A headless:"allow" without
  // acknowledgeRisk throws here and aborts startup on purpose.
  const policyStore = new PolicyStore({ log });
  await policyStore.load();
  Object.assign(server.policyContext, policyContextFor(policyStore));

  if (transport === 'stdio') {
    log.info('Starting MCP server (stdio transport)...');
    server.runStdio().then(() => process.exit(0)).catch((err) => {
      log.error('MCP server error: ' + err.message);
      process.exit(1);
    });
  } else {
    log.error(`Unsupported transport: ${transport}`);
    process.exit(1);
  }
}

main().catch((err) => {
  log.error(`MCP server failed to start: ${err.message}`);
  process.exit(1);
});
