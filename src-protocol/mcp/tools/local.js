const { localExec } = require('../../../src-runtime/exec/execShared');
const { maxOutputBytes } = require('../../../src-runtime/exec/toolResult');
const { getSpillStore } = require('../../../src-runtime/exec/outputSpill');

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
          capture: { type: 'string', enum: ['truncate', 'disk'], description: 'truncate (default): return the first maxOutputBytes plus totalBytes. disk: spill the FULL output to a temp file and return an outputId for exec_read paging.', default: 'truncate' },
        },
        required: ['command'],
      },
      handler: async (args) => {
        const { command, cwd, timeoutSeconds, capture } = args;
        if (!command) throw new Error('Missing command');
        return localExec(command, {
          cwd,
          timeoutSeconds,
          maxOutputBytes: maxOutputBytes(),
          spill: capture === 'disk' ? getSpillStore().open() : null,
        });
      },
    },
  ];
}

module.exports = { createLocalTools };
