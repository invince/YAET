const { createBuiltinAiHandlers } = require('../../runtime/tools/builtin-ai');

function getToolDefinitions() {
  return [
    {
      type: 'function',
      function: {
        name: 'profile_list',
        description: 'Search available connection profiles. Returns only id, name and type — use the id with other tools via profileId. Hosts and all credentials stay in the main process and are never exposed.',
        parameters: {
          type: 'object',
          properties: {
            keyword: { type: 'string', description: 'Optional keyword to filter by profile name' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'local_execute',
        description: 'Execute a command on the local machine directly (no profile needed). Runs in the user\'s active terminal directory when available (same cwd as the terminal the user is looking at); otherwise in the app home directory. The returned `cwd` field tells you where it ran — trust it over guesses.',
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string', description: 'Command to execute on the local machine' },
          },
          required: ['command'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'scp_list_files',
        description: 'List files in a remote directory via SFTP using a saved profile',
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
        name: 'scp_read_file',
        description: 'Read a remote text file via SFTP using a saved profile. Binary files are rejected (use *_download_file). Large files are truncated (see truncated/totalBytes).',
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
        name: 'scp_write_file',
        description: 'Write content to a remote file via SFTP using a saved profile',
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
        name: 'session_list',
        description: 'List all active terminal sessions (SSH, Local, Telnet, WinRM, VNC) visible to the AI',
        parameters: {
          type: 'object',
          properties: {},
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'session_read',
        description: 'Read recent output from a terminal session by session ID. Returns the buffered output lines.',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Session ID (from session_list)' },
            lastN: { type: 'number', description: 'Optional number of recent output lines to read (default: use maxBufferLines setting)' },
          },
          required: ['id'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'terminal_open',
        description: 'Open a persistent terminal session for AI interaction (SSH/Telnet/WinRM/Serial/local only). The session stays connected and can be used with session_write/session_read. File-explorer profiles cannot be opened — use scp_*/local_execute instead.',
        parameters: {
          type: 'object',
          properties: {
            profileId: { type: 'string', description: 'ID of the profile to use. Omit for local terminal.' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'session_write',
        description: 'Send input to an AI-owned terminal session. Only works on sessions created by terminal_open.',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Session ID (must be AI-owned, from session_list)' },
            input: { type: 'string', description: 'Input to send to the session (e.g. a shell command)' },
          },
          required: ['id', 'input'],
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

const SENSITIVE_TOOLS = ['local_execute', 'session_write', 'terminal_open'];

// P0-2: file-mutating tools always go through the approval gate (auto mode
// prompts for them, see ApprovalManager._isDangerous). Read-only tools
// (profile_list, *_list_files, *_read_file, *_search_files, session_*) don't.
const DESTRUCTIVE_FILE_TOOL_SUFFIX = /_(write_file|delete_files|rename_file|copy_files|move_files|create_folder|download_file)$/;

function needsApproval(toolName) {
  return SENSITIVE_TOOLS.includes(toolName) || DESTRUCTIVE_FILE_TOOL_SUFFIX.test(toolName || '');
}

async function executeTool(runtime, toolName, args, sessionContext = {}) {
  if (needsApproval(toolName) && runtime?.approvalManager) {
    const result = await runtime.approvalManager.request(toolName, args);
    if (!result.approved) {
      return { error: `Command rejected: ${result.reason}` };
    }
  }

  const handlers = createBuiltinAiHandlers({ runtime, sessionContext });
  const handler = handlers[toolName];
  if (!handler) throw new Error(`Unknown tool: ${toolName}`);
  return handler(args);
}

module.exports = { getToolDefinitions, executeTool };
