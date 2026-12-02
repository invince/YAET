const { localExec } = require('../../common/execShared');

function createLocalTools() {
  return [
    {
      name: 'local_execute',
      description: 'Execute a command on the local machine. Returns a structured result {ok, exitCode, stdout, stderr, truncated, totalBytes}; a nonzero exit code is NOT an error (ok stays true).',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Command to execute' },
          cwd: { type: 'string', description: 'Working directory (default: the MCP server process cwd)' },
          timeoutSeconds: { type: 'number', description: 'Seconds to wait before timing out (default: 30). Raise for long-running commands.', default: 30 },
        },
        required: ['command'],
      },
      handler: async (args) => {
        const { command, cwd, timeoutSeconds } = args;
        if (!command) throw new Error('Missing command');
        return localExec(command, { cwd, timeoutSeconds });
      },
    },
  ];
}

module.exports = { createLocalTools };
