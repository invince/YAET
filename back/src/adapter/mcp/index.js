#!/usr/bin/env node
const { MCPServer } = require('./server');
const { registerAll } = require('./setup');
const { resolveMasterKey } = require('../../runtime/credentials/masterKey');
const { Logger } = require('../../runtime/platform/logger');
const { bootstrapPlugins } = require('../../host/plugins/loader');

const log = new Logger('mcp-server');

function getMasterKey() {
  return resolveMasterKey();
}

function main() {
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

main();
