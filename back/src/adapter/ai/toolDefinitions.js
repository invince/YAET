const { createBuiltinAiHandlers } = require('../../runtime/tools/builtin-ai');
const { createSharedTools } = require('../../runtime/tools/shared');
const { createPolicyEnv, sanitizeCommandRules } = require('../../runtime/policy');
const { buildApprovalRules } = require('../../runtime/policy/approvalRules');
const { runTool } = require('../../runtime/execution/toolRunner');

/**
 * These four names also exist for MCP/ACP, so their schema is taken from the
 * shared implementation instead of being hand-maintained here (structure doc
 * §6: one name, one schema, one handler). The factories below are never called
 * — only the name/description/inputSchema are read.
 */
const SHARED_BACKED_AI_NAMES = [
  'local_execute',
  'scp_list_files',
  'scp_read_file',
  'scp_write_file',
  // §6/§11.1 renames: the AI now speaks the shared session_*/yaet_profiles names
  'session_attach',
  'session_send',
  'session_read',
  'session_list',
  'yaet_profiles',
];

function sharedBackedDefinitions() {
  const unused = () => { throw new Error('schema-only: factories are never called here'); };
  const tools = createSharedTools({
    getMasterKey: unused,
    createSshSession: unused,
    createScpExplorer: unused,
    origin: { caller: 'ai', uiPresent: true },
  });
  return tools
    .filter((tool) => SHARED_BACKED_AI_NAMES.includes(tool.name))
    .map((tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
      },
    }));
}

function getToolDefinitions() {
  return [
    ...sharedBackedDefinitions(),





    {
      type: 'function',
      function: {
        name: 'scp_delete_files',
        description: 'Delete files or folders on a remote server via SFTP using a saved profile',
        parameters: {
          type: 'object',
          properties: {
            profileId: { type: 'string', description: 'ID of the profile to use' },
            path: { type: 'string', description: 'Parent directory path' },
            items: {
              type: 'array',
              description: 'Array of items to delete, each with name and type (file/folder)',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string', description: 'File or folder name' },
                  type: { type: 'string', enum: ['file', 'folder'], description: 'Item type' },
                },
              },
            },
          },
          required: ['profileId', 'path', 'items'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'scp_rename_file',
        description: 'Rename a file or folder on a remote server via SFTP using a saved profile',
        parameters: {
          type: 'object',
          properties: {
            profileId: { type: 'string', description: 'ID of the profile to use' },
            path: { type: 'string', description: 'Parent directory path' },
            name: { type: 'string', description: 'Current file/folder name' },
            newName: { type: 'string', description: 'New file/folder name' },
          },
          required: ['profileId', 'path', 'name', 'newName'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'scp_copy_files',
        description: 'Copy files or folders on a remote server via SFTP using a saved profile',
        parameters: {
          type: 'object',
          properties: {
            profileId: { type: 'string', description: 'ID of the profile to use' },
            path: { type: 'string', description: 'Source directory path' },
            names: {
              type: 'array',
              items: { type: 'string' },
              description: 'Array of file/folder names to copy',
            },
            targetPath: { type: 'string', description: 'Target directory path' },
          },
          required: ['profileId', 'path', 'names', 'targetPath'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'scp_move_files',
        description: 'Move files or folders on a remote server via SFTP using a saved profile',
        parameters: {
          type: 'object',
          properties: {
            profileId: { type: 'string', description: 'ID of the profile to use' },
            path: { type: 'string', description: 'Source directory path' },
            names: {
              type: 'array',
              items: { type: 'string' },
              description: 'Array of file/folder names to move',
            },
            targetPath: { type: 'string', description: 'Target directory path' },
          },
          required: ['profileId', 'path', 'names', 'targetPath'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'scp_create_folder',
        description: 'Create a new folder on a remote server via SFTP using a saved profile',
        parameters: {
          type: 'object',
          properties: {
            profileId: { type: 'string', description: 'ID of the profile to use' },
            path: { type: 'string', description: 'Parent directory path' },
            name: { type: 'string', description: 'New folder name' },
          },
          required: ['profileId', 'path', 'name'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'scp_download_file',
        description: 'Download a remote file to local disk via SFTP. If localPath is provided, writes directly to that path and returns the local path. Otherwise returns base64 content.',
        parameters: {
          type: 'object',
          properties: {
            profileId: { type: 'string', description: 'ID of the profile to use' },
            path: { type: 'string', description: 'Remote file path' },
            localPath: { type: 'string', description: 'Optional local file path to save the download to. Must be inside the AI download directory (~/yaet-downloads/ by default, overridable via settings; relative names land there automatically).' },
          },
          required: ['profileId', 'path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'scp_search_files',
        description: 'Search for files on a remote server via SFTP using a saved profile',
        parameters: {
          type: 'object',
          properties: {
            profileId: { type: 'string', description: 'ID of the profile to use' },
            path: { type: 'string', description: 'Directory path to search in' },
            searchString: { type: 'string', description: 'Search pattern (supports wildcards)' },
            caseSensitive: { type: 'boolean', description: 'Whether search is case-sensitive (default false)' },
            showHiddenItems: { type: 'boolean', description: 'Include hidden files in results (default false)' },
          },
          required: ['profileId', 'path', 'searchString'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'ftp_list_files',
        description: 'List files in a remote directory via FTP using a saved profile',
        parameters: {
          type: 'object',
          properties: {
            profileId: { type: 'string', description: 'ID of the profile to use' },
            path: { type: 'string', description: 'Remote directory path' },
          },
          required: ['profileId', 'path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'ftp_read_file',
        description: 'Read a remote text file via FTP using a saved profile. Binary files are rejected (use *_download_file). Large files are truncated (see truncated/totalBytes).',
        parameters: {
          type: 'object',
          properties: {
            profileId: { type: 'string', description: 'ID of the profile to use' },
            path: { type: 'string', description: 'Remote file path' },
            maxBytes: { type: 'number', description: 'Max bytes to return (default 131072, clamped to 1024-1048576)' },
          },
          required: ['profileId', 'path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'ftp_write_file',
        description: 'Write content to a remote file via FTP using a saved profile',
        parameters: {
          type: 'object',
          properties: {
            profileId: { type: 'string', description: 'ID of the profile to use' },
            path: { type: 'string', description: 'Remote file path' },
            content: { type: 'string', description: 'File content to write' },
          },
          required: ['profileId', 'path', 'content'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'ftp_delete_files',
        description: 'Delete files or folders on a remote server via FTP using a saved profile',
        parameters: {
          type: 'object',
          properties: {
            profileId: { type: 'string', description: 'ID of the profile to use' },
            path: { type: 'string', description: 'Parent directory path' },
            items: {
              type: 'array',
              description: 'Array of items to delete, each with name and type (file/folder)',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string', description: 'File or folder name' },
                  type: { type: 'string', enum: ['file', 'folder'], description: 'Item type' },
                },
              },
            },
          },
          required: ['profileId', 'path', 'items'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'ftp_rename_file',
        description: 'Rename a file or folder on a remote server via FTP using a saved profile',
        parameters: {
          type: 'object',
          properties: {
            profileId: { type: 'string', description: 'ID of the profile to use' },
            path: { type: 'string', description: 'Parent directory path' },
            name: { type: 'string', description: 'Current file/folder name' },
            newName: { type: 'string', description: 'New file/folder name' },
          },
          required: ['profileId', 'path', 'name', 'newName'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'ftp_copy_files',
        description: 'Copy files or folders on a remote server via FTP using a saved profile',
        parameters: {
          type: 'object',
          properties: {
            profileId: { type: 'string', description: 'ID of the profile to use' },
            path: { type: 'string', description: 'Source directory path' },
            names: {
              type: 'array',
              items: { type: 'string' },
              description: 'Array of file/folder names to copy',
            },
            targetPath: { type: 'string', description: 'Target directory path' },
          },
          required: ['profileId', 'path', 'names', 'targetPath'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'ftp_move_files',
        description: 'Move files or folders on a remote server via FTP using a saved profile',
        parameters: {
          type: 'object',
          properties: {
            profileId: { type: 'string', description: 'ID of the profile to use' },
            path: { type: 'string', description: 'Source directory path' },
            names: {
              type: 'array',
              items: { type: 'string' },
              description: 'Array of file/folder names to move',
            },
            targetPath: { type: 'string', description: 'Target directory path' },
          },
          required: ['profileId', 'path', 'names', 'targetPath'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'ftp_create_folder',
        description: 'Create a new folder on a remote server via FTP using a saved profile',
        parameters: {
          type: 'object',
          properties: {
            profileId: { type: 'string', description: 'ID of the profile to use' },
            path: { type: 'string', description: 'Parent directory path' },
            name: { type: 'string', description: 'New folder name' },
          },
          required: ['profileId', 'path', 'name'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'ftp_download_file',
        description: 'Download a remote file to local disk via FTP. If localPath is provided, writes directly to that path. Otherwise returns base64 content.',
        parameters: {
          type: 'object',
          properties: {
            profileId: { type: 'string', description: 'ID of the profile to use' },
            path: { type: 'string', description: 'Remote file path' },
            localPath: { type: 'string', description: 'Optional local file path to save to. Must be inside the AI download directory (~/yaet-downloads/ by default).' },
          },
          required: ['profileId', 'path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'ftp_search_files',
        description: 'Search for files on a remote server via FTP using a saved profile',
        parameters: {
          type: 'object',
          properties: {
            profileId: { type: 'string', description: 'ID of the profile to use' },
            path: { type: 'string', description: 'Directory path to search in' },
            searchString: { type: 'string', description: 'Search pattern (supports wildcards)' },
            caseSensitive: { type: 'boolean', description: 'Whether search is case-sensitive (default false)' },
            showHiddenItems: { type: 'boolean', description: 'Include hidden files in results (default false)' },
          },
          required: ['profileId', 'path', 'searchString'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'samba_list_files',
        description: 'List files in a remote directory via Samba/SMB using a saved profile',
        parameters: {
          type: 'object',
          properties: {
            profileId: { type: 'string', description: 'ID of the profile to use' },
            path: { type: 'string', description: 'Remote directory path' },
          },
          required: ['profileId', 'path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'samba_read_file',
        description: 'Read a remote text file via Samba/SMB using a saved profile. Binary files are rejected (use *_download_file). Large files are truncated (see truncated/totalBytes).',
        parameters: {
          type: 'object',
          properties: {
            profileId: { type: 'string', description: 'ID of the profile to use' },
            path: { type: 'string', description: 'Remote file path' },
            maxBytes: { type: 'number', description: 'Max bytes to return (default 131072, clamped to 1024-1048576)' },
          },
          required: ['profileId', 'path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'samba_write_file',
        description: 'Write content to a remote file via Samba/SMB using a saved profile',
        parameters: {
          type: 'object',
          properties: {
            profileId: { type: 'string', description: 'ID of the profile to use' },
            path: { type: 'string', description: 'Remote file path' },
            content: { type: 'string', description: 'File content to write' },
          },
          required: ['profileId', 'path', 'content'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'samba_delete_files',
        description: 'Delete files or folders on a remote server via Samba/SMB using a saved profile',
        parameters: {
          type: 'object',
          properties: {
            profileId: { type: 'string', description: 'ID of the profile to use' },
            path: { type: 'string', description: 'Parent directory path' },
            items: {
              type: 'array',
              description: 'Array of items to delete, each with name and type (file/folder)',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string', description: 'File or folder name' },
                  type: { type: 'string', enum: ['file', 'folder'], description: 'Item type' },
                },
              },
            },
          },
          required: ['profileId', 'path', 'items'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'samba_rename_file',
        description: 'Rename a file or folder on a remote server via Samba/SMB using a saved profile',
        parameters: {
          type: 'object',
          properties: {
            profileId: { type: 'string', description: 'ID of the profile to use' },
            path: { type: 'string', description: 'Parent directory path' },
            name: { type: 'string', description: 'Current file/folder name' },
            newName: { type: 'string', description: 'New file/folder name' },
          },
          required: ['profileId', 'path', 'name', 'newName'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'samba_copy_files',
        description: 'Copy files or folders on a remote server via Samba/SMB using a saved profile',
        parameters: {
          type: 'object',
          properties: {
            profileId: { type: 'string', description: 'ID of the profile to use' },
            path: { type: 'string', description: 'Source directory path' },
            names: {
              type: 'array',
              items: { type: 'string' },
              description: 'Array of file/folder names to copy',
            },
            targetPath: { type: 'string', description: 'Target directory path' },
          },
          required: ['profileId', 'path', 'names', 'targetPath'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'samba_move_files',
        description: 'Move files or folders on a remote server via Samba/SMB using a saved profile',
        parameters: {
          type: 'object',
          properties: {
            profileId: { type: 'string', description: 'ID of the profile to use' },
            path: { type: 'string', description: 'Source directory path' },
            names: {
              type: 'array',
              items: { type: 'string' },
              description: 'Array of file/folder names to move',
            },
            targetPath: { type: 'string', description: 'Target directory path' },
          },
          required: ['profileId', 'path', 'names', 'targetPath'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'samba_create_folder',
        description: 'Create a new folder on a remote server via Samba/SMB using a saved profile',
        parameters: {
          type: 'object',
          properties: {
            profileId: { type: 'string', description: 'ID of the profile to use' },
            path: { type: 'string', description: 'Parent directory path' },
            name: { type: 'string', description: 'New folder name' },
          },
          required: ['profileId', 'path', 'name'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'samba_download_file',
        description: 'Download a remote file to local disk via Samba/SMB. If localPath is provided, writes directly to that path. Otherwise returns base64 content.',
        parameters: {
          type: 'object',
          properties: {
            profileId: { type: 'string', description: 'ID of the profile to use' },
            path: { type: 'string', description: 'Remote file path' },
            localPath: { type: 'string', description: 'Optional local file path to save to. Must be inside the AI download directory (~/yaet-downloads/ by default).' },
          },
          required: ['profileId', 'path'],
        },
      },
    },




    {
      type: 'function',
      function: {
        name: 'samba_search_files',
        description: 'Search for files on a remote server via Samba/SMB using a saved profile',
        parameters: {
          type: 'object',
          properties: {
            profileId: { type: 'string', description: 'ID of the profile to use' },
            path: { type: 'string', description: 'Directory path to search in' },
            searchString: { type: 'string', description: 'Search pattern (supports wildcards)' },
            caseSensitive: { type: 'boolean', description: 'Whether search is case-sensitive (default false)' },
            showHiddenItems: { type: 'boolean', description: 'Include hidden files in results (default false)' },
          },
          required: ['profileId', 'path', 'searchString'],
        },
      },
    },
  ];
}

/**
 * Ask the shared approval queue. Rejection is a normal lifecycle outcome: the
 * agent runner returns POLICY_DENIED, the handler never runs.
 */
function grantScopeFor(action, args = {}) {
  if (args.profileId) return `profile:${args.profileId}#${action.verb}`;
  if (String(action.verb || '').startsWith('session.')) {
    const sessionId = args.sessionId || args.id;
    if (sessionId) return `session:${sessionId}#${action.verb}`;
  }
  const filePath = args.localPath || args.path;
  if (filePath) return `path:${filePath}`;
  return null;
}

function approvalFor(runtime, sessionContext, args) {
  return (action, verdict) => {
    const queue = runtime?.approvalQueue;
    if (!queue || typeof queue.request !== 'function') return false;
    const grantScope = grantScopeFor(action, args);
    const grantTtlMs = sessionContext.grantTtlMs
      ?? runtime?.policyStore?.getDefaults?.().grantTtlMs
      ?? 10 * 60 * 1000;
    return queue.request({
      action,
      policyId: verdict.policyId,
      uiPresent: sessionContext.uiPresent !== false,
      foreground: sessionContext.foreground !== false,
      signal: sessionContext.signal,
      grantScope: grantScope || undefined,
      grantTtlMs,
      meta: {
        kind: 'tool',
        toolName: action.tool,
        args: args || {},
        grantScope,
        grantTtlMs,
      },
    }).then((outcome) => !!outcome.approved);
  };
}

async function executeTool(runtime, toolName, args, sessionContext = {}) {
  const policyStore = runtime?.policyStore;
  const policy = policyStore ? policyStore.get() : null;
  const commandRules = policyStore
    ? policyStore.getCommandRules()
    : sanitizeCommandRules(sessionContext.safetyRules || null);
  const policyEnv = createPolicyEnv({
    downloadDir: sessionContext.downloadDir,
    commandRules,
    grants: runtime?.grantStore || null,
    policyDefaults: policy ? policy.defaults : null,
    policyAcknowledgedRisk: policy ? policy.acknowledgeRisk : false,
  });
  const rules = policyStore ? policyStore.getEffectiveRules() : buildApprovalRules(commandRules.mode);
  const handlers = createBuiltinAiHandlers({ runtime, sessionContext });
  const handler = handlers[toolName];

  return runTool({
    name: toolName,
    args,
    source: 'ai',
    agent: 'ai',
    env: policyEnv,
    rules,
    approval: approvalFor(runtime, sessionContext, args),
    execute: async () => {
      if (!handler) {
        const error = new Error(`Unknown tool: ${toolName}`);
        error.code = 'UNKNOWN_TOOL';
        throw error;
      }
      return handler(args);
    },
  });
}

module.exports = { getToolDefinitions, executeTool };