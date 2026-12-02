#!/usr/bin/env node
const { ACPServer } = require('./server');
const { createAcpTools } = require('./tools');
const { Logger } = require('../common/logger');
const { SshTerminalSession } = require('../../plugins/ssh-terminal/backend/ssh.connector');
const { resolveMasterKey } = require('../common/masterKey');
const { createSshPool } = require('../common/sshPool');
const { createHeadlessTunnelService } = require('../common/headlessTunnelRuntime');

const log = new Logger('acp-server');

function main() {
  const getMasterKey = async () => resolveMasterKey();

  const sshPool = createSshPool({
    createSession: (config) => new SshTerminalSession(log, config),
  });

  const server = new ACPServer({
    name: 'YAET ACP Server',
    version: '5.0.0',
  });

  // Same factories as the MCP server (see ./tools.js) so the two protocol
  // surfaces cannot drift apart again — ACP used to hand-write three tools and
  // silently lacked yaet_profiles, the scp family and detached exec.
  const tunnelService = createHeadlessTunnelService({ log, getMasterKey });
  const tools = createAcpTools({
    getMasterKey,
    sshPool,
    log,
    tunnelService,
    createSshSession: (config) => new SshTerminalSession(log, config),
  });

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

main();
