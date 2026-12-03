#!/usr/bin/env node
const path = require('path');

function printHelp() {
  console.log(`
YAET Protocol Server - MCP/ACP Server CLI
==========================================

Usage:
  node src-protocol/cli.js <command> [options]

Commands:
  mcp           Start MCP server (Model Context Protocol)
  acp           Start ACP server (Agent Communication Protocol)
  masterkey     Manage the master key on headless machines (set|check)
  cloud         Cloud sync on headless machines (status|download|setup)
  doctor        Local self-check for headless machines
  upgrade       Upgrade to the latest release (--check: compare only;
                /opt deb installs print the apt command and exit 2)
  known-hosts   Host-key management (probe|pin|import|list)

Options:
  --transport <type>   Transport type: stdio (default)
  --port <number>      Port for SSE transport (future use)
  --help              Show this help

Examples:
  node src-protocol/cli.js mcp
  node src-protocol/cli.js acp
  node src-protocol/cli.js mcp --transport stdio

Claude Desktop Config (claude_desktop_config.json):
  {
    "mcpServers": {
      "yaet": {
        "command": "node",
        "args": ["path/to/yaet/src-protocol/cli.js", "mcp"]
      }
    }
  }
`);
}

function runCommand(args) {
  if (args.includes('--help') || args.includes('-h') || args.length === 0) {
    printHelp();
    process.exit(0);
  }

  const command = args[0];

  switch (command) {
    case 'mcp':
      require('./mcp/index');
      break;
    case 'acp':
      require('./acp/index');
      break;
    case 'masterkey': {
      const { runMasterkey } = require('./masterkey/command');
      runMasterkey(args.slice(1)).then(
        () => process.exit(0),
        (err) => { console.error(`Error: ${err.message}`); process.exit(1); }
      );
      break;
    }
    case 'cloud': {
      const { runCloud } = require('./cloud/command');
      runCloud(args.slice(1)).then(
        () => process.exit(0),
        (err) => { console.error(`Error: ${err.message}`); process.exit(1); }
      );
      break;
    }
    case 'doctor': {
      const { runDoctor } = require('./doctor/command');
      runDoctor(args.slice(1)).then(
        () => process.exit(0),
        (err) => { console.error(`Error: ${err.message}`); process.exit(1); }
      );
      break;
    }
    case 'upgrade': {
      const { runUpgrade } = require('./upgrade/command');
      runUpgrade(args.slice(1)).then(
        (code = 0) => process.exit(code),
        (err) => { console.error(`Error: ${err.message}`); process.exit(1); }
      );
      break;
    }
    case 'known-hosts': {
      const { runHostkey } = require('./hostkey/command');
      runHostkey(args.slice(1)).then(
        (code = 0) => process.exit(code),
        (err) => { console.error(`Error: ${err.message}`); process.exit(err.exitCode || 1); }
      );
      break;
    }
    default:
      console.error(`Unknown command: ${command}`);
      printHelp();
      process.exit(1);
  }
}

function main() {
  runCommand(process.argv.slice(2));
}

if (require.main === module) {
  main();
}

module.exports = { runCommand };
