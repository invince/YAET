#!/usr/bin/env node
const path = require('path');
const { runAuditedCommand } = require('../../runtime/execution/entries/cli');

function printHelp() {
  console.log(`
YAET Protocol Server - MCP/ACP Server CLI
==========================================

Usage:
  node back/src/adapter/cli/index.js <command> [options]

Commands:
  mcp           Start MCP server (Model Context Protocol)
  acp           Start ACP server (Agent Communication Protocol)
  masterkey     Manage the master key on headless machines (set|check)
  cloud         Cloud sync on headless machines (status|download|setup)
  doctor        Local self-check for headless machines
  upgrade       Upgrade to the latest release (--check: compare only;
                --channel stable|beta; /opt deb installs print the apt
                command and exit 2)
  known-hosts   Host-key management (probe|pin|import|list)
  profiles      OpenSSH migration (import-ssh-config|export-ssh-config)
  replay        Replay an asciinema v2 recording (.cast) to stdout

Options:
  --transport <type>   Transport type: stdio (default)
  --port <number>      Port for SSE transport (future use)
  --help              Show this help

Examples:
  node back/src/adapter/cli/index.js mcp
  node back/src/adapter/cli/index.js acp
  node back/src/adapter/cli/index.js mcp --transport stdio

Claude Desktop Config (claude_desktop_config.json):
  {
    "mcpServers": {
      "yaet": {
        "command": "node",
        "args": ["path/to/yaet/back/src/adapter/cli/index.js", "mcp"]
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
      require('../mcp/index');
      break;
    case 'acp':
      require('../acp/index');
      break;
    case 'masterkey': {
      const { runMasterkey } = require('./commands/masterkey');
      runAuditedCommand('masterkey', args.slice(1), () => runMasterkey(args.slice(1))).then(
        () => process.exit(0),
        (err) => { console.error(`Error: ${err.message}`); process.exit(err.exitCode || 1); }
      );
      break;
    }
    case 'cloud': {
      const { runCloud } = require('./commands/cloud');
      runAuditedCommand('cloud', args.slice(1), () => runCloud(args.slice(1))).then(
        () => process.exit(0),
        (err) => { console.error(`Error: ${err.message}`); process.exit(err.exitCode || 1); }
      );
      break;
    }
    case 'doctor': {
      const { runDoctor } = require('./commands/doctor');
      runAuditedCommand('doctor', args.slice(1), () => runDoctor(args.slice(1))).then(
        () => process.exit(0),
        (err) => { console.error(`Error: ${err.message}`); process.exit(err.exitCode || 1); }
      );
      break;
    }
    case 'upgrade': {
      const { runUpgrade } = require('./commands/upgrade');
      runAuditedCommand('upgrade', args.slice(1), () => runUpgrade(args.slice(1))).then(
        (code = 0) => process.exit(code),
        (err) => { console.error(`Error: ${err.message}`); process.exit(err.exitCode || 1); }
      );
      break;
    }
    case 'known-hosts': {
      // Composition root for the one CLI command that needs a live session:
      // the connector registry is filled lazily from the plugin manifests here
      // instead of by requiring a plugin inside the command.
      require('../../host/plugins/loader').bootstrapPlugins({ ctx: {} });
      const { runHostkey } = require('./commands/hostkey');
      runAuditedCommand('known-hosts', args.slice(1), () => runHostkey(args.slice(1))).then(
        (code = 0) => process.exit(code),
        (err) => { console.error(`Error: ${err.message}`); process.exit(err.exitCode || 1); }
      );
      break;
    }
    case 'profiles': {
      const { runProfiles } = require('./commands/profiles');
      runAuditedCommand('profiles', args.slice(1), () => runProfiles(args.slice(1))).then(
        (code = 0) => process.exit(code),
        (err) => { console.error(`Error: ${err.message}`); process.exit(err.exitCode || 1); }
      );
      break;
    }
    case 'replay': {
      const { runReplay } = require('./commands/replay');
      runAuditedCommand('replay', args.slice(1), () => runReplay(args.slice(1))).then(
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
