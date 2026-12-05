const { Logger } = require('../../platform/logger');
const { resolveConfig } = require('../../credentials/credentialResolver');
const { maxOutputBytes } = require('../../exec/toolResult');
const {
  normalizeRemotePath,
  isAbsoluteRemotePath,
  remoteParentDir,
  remoteBaseName,
  joinRemote,
} = require('../../exec/pathUtil');

const { resolveMasterKey } = require('../../credentials/masterKey');

const log = new Logger('mcp-scp');
const BINARY_PROBE_BYTES = 8192;

async function looksBinary(explorer, path, buffer, start, totalBytes) {
  if (buffer.includes(0)) return true;
  const probeLength = Math.min(BINARY_PROBE_BYTES, totalBytes);
  if (probeLength <= 0) return false;
  if (start === 0 && buffer.length >= probeLength) return false;
  try {
    const head = await explorer.readFileRange(path, { offset: 0, limit: probeLength });
    return head.buffer.includes(0);
  } catch {
    return false;
  }
}

async function defaultGetMasterKey() {
  return resolveMasterKey();
}

function scpFailure(code, message, extra = {}) {
  return {
    ok: false,
    code,
    error: message,
    ...extra,
  };
}

function credentialProperties() {
  return {
    profileId: {
      type: 'string',
      description: 'YAET profile id (from yaet_profiles). Preferred stable identifier; overrides profileName and manual creds.',
    },
    profileName: {
      type: 'string',
      description: 'YAET profile name (e.g. "0 PVE Nuc"). Resolves host/username/password from encrypted YAET store. Ignored if profileId is given.',
    },
    host: {
      type: 'string',
      description: 'SSH server hostname or IP (ignored if profileId/profileName given)',
    },
    port: {
      type: 'number',
      description: 'SSH port (default: 22)',
      default: 22,
    },
    username: {
      type: 'string',
      description: 'SSH username (ignored if profileId/profileName given)',
    },
      password: {
        type: 'string',
        description: 'SSH password (manual only; rejected unless YAET_MCP_ALLOW_PLAINTEXT=1; optional if using key)',
      },
    privateKey: {
      type: 'string',
      description: 'SSH private key path or content (manual only; optional)',
    },
  };
}

function requiredAbsolutePath(value) {
  if (value == null || value === '') {
    return { error: scpFailure('PATH_REQUIRED', 'A remote path is required') };
  }

  const normalized = normalizeRemotePath(value);
  if (!isAbsoluteRemotePath(normalized)) {
    return {
      error: scpFailure('PATH_NOT_ABSOLUTE', `Remote path '${normalized}' must start with /`, {
        path: normalized,
        hint: 'Pass an absolute remote path such as /tmp/file.txt.',
      }),
    };
  }

  return { path: normalized };
}

function requiredNameSegment(value) {
  const name = String(value == null ? '' : value);
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
    return {
      error: scpFailure('NAME_INVALID', "'name' must be a single path segment", {
        name,
        hint: 'Pass only a file name (no /, \\, . or ..). Use path for the full target.',
      }),
    };
  }
  return { name };
}

function statIsDirectory(stat) {
  if (!stat) return false;
  if (stat.isDirectory === true) return true;
  if (typeof stat.isDirectory === 'function') return !!stat.isDirectory();
  return false;
}

async function statOrError(explorer, path) {
  try {
    return { stat: await explorer.stat(path) };
  } catch (err) {
    return { error: scpFailure('PATH_NOT_FOUND', `Remote path '${path}' was not found`, { path, hint: err.message }) };
  }
}

const SAFE_CHMOD_MODES = new Set([
  '400', '444', '500', '550', '555',
  '600', '640', '644', '660', '664',
  '700', '750', '755', '770', '775',
]);

function normalizeChmodMode(value) {
  const raw = value == null ? '' : String(value).trim().replace(/^0o/i, '');
  if (!/^[0-7]{3,4}$/.test(raw)) {
    return { error: scpFailure('CHMOD_MODE_INVALID', "Mode must be a 3-4 digit octal permission such as '644' or '0755'") };
  }

  const decimal = Number.parseInt(raw, 8);
  const mode = decimal.toString(8);
  if (!SAFE_CHMOD_MODES.has(mode)) {
    return {
      error: scpFailure('CHMOD_MODE_NOT_ALLOWED', `Mode '${mode}' is not in the safe chmod whitelist`, {
        mode,
        allowed: Array.from(SAFE_CHMOD_MODES),
        hint: 'Use conservative file/dir modes such as 600, 644, 700, or 755. Avoid world-writable modes like 666 or 777.',
      }),
    };
  }
  return { mode, decimal };
}

async function ensureParentDirectory(explorer, path) {
  const parent = remoteParentDir(path);
  const result = await statOrError(explorer, parent);
  if (result.error) {
    return scpFailure('PARENT_NOT_FOUND', `Parent directory '${parent}' was not found`, {
      path,
      parent,
      hint: result.error.hint,
    });
  }

  if (!statIsDirectory(result.stat)) {
    return scpFailure('PARENT_NOT_DIRECTORY', `Parent path '${parent}' is not a directory`, {
      path,
      parent,
    });
  }

  return null;
}

function fileEntryFromStat(path, stat) {
  return {
    path,
    parent: remoteParentDir(path),
    name: remoteBaseName(path),
    type: statIsDirectory(stat) ? 'directory' : 'file',
    size: stat.size == null ? null : Number(stat.size) || 0,
    mode: stat.mode == null ? null : Number(stat.mode),
    modifyTime: stat.modifyTime == null ? null : Number(stat.modifyTime) || 0,
    isDirectory: statIsDirectory(stat),
    isFile: stat.isFile === true || (!statIsDirectory(stat) && stat.isSymbolicLink !== true),
    isSymbolicLink: stat.isSymbolicLink === true,
  };
}

/**
 * Instantiate the file explorer from whatever `createExplorer` is.
 *
 * Production passes the `ScpFileExplorer` **class** (needs `new`); tests pass an
 * arrow factory (cannot be `new`ed). Calling a class without `new` throws
 * `Class constructor ScpFileExplorer cannot be invoked without 'new'`, which the
 * injected-factory tests never caught — so resolve the shape here, once.
 */
function makeExplorer(createExplorer, log, config) {
  const isClass = typeof createExplorer === 'function' && createExplorer.prototype != null;
  return isClass ? new createExplorer(log, config) : createExplorer(log, config);
}

/**
 * Build (or inject) the explorer for one tool call.
 *
 * MCP/ACP resolve the profile themselves (credentialResolver + master key).
 * The built-in AI already holds a live connector for the profile, so it passes
 * `options.getExplorer(args)` and no master key is involved.
 */
async function resolveExplorer(getMasterKey, createExplorer, options, args) {
  if (typeof options.getExplorer === 'function') {
    const injected = await options.getExplorer(args);
    if (injected) return injected;
  }
  const config = await resolveConfig(args, getMasterKey);
  return makeExplorer(createExplorer, log, config);
}

function missingExplorerFactory() {
  throw Object.assign(new Error('SCP explorer factory not provided'), {
    code: 'SCP_RUNTIME_UNAVAILABLE',
  });
}

function createSCPTools(getMasterKey = defaultGetMasterKey, createExplorer = missingExplorerFactory, options = {}) {
  return [
    {
      name: 'scp_list_files',
      description: 'List files in a remote directory via SFTP/SCP. Prefer profileId from yaet_profiles, or use profileName, OR pass host/username/password manually.',
      inputSchema: {
        type: 'object',
        properties: {
          ...credentialProperties(),
          path: {
            type: 'string',
            description: 'Remote directory path (default: /). Relative paths are resolved from the SSH user home directory.',
            default: '/',
          },
          limit: {
            type: 'number',
            description: 'Max entries to return (default: 200). Raise only if you really need more.',
            default: 200,
          },
          offset: {
            type: 'number',
            description: 'Entries to skip, for pagination (default: 0)',
            default: 0,
          },
          sort: {
            type: 'string',
            enum: ['name', 'size', 'mtime'],
            description: 'Sort order (default: name)',
            default: 'name',
          },
        },
        required: [],
      },
      handler: async (args) => {
        const explorer = await resolveExplorer(getMasterKey, createExplorer, options, args);
        const directory = normalizeRemotePath(args.path == null || args.path === '' ? '/' : args.path);
        let data;
        try {
          data = await explorer.listFiles(directory);
        } catch (err) {
          return scpFailure('LIST_FAILED', `Failed to list '${directory}'`, { path: directory, hint: err.message });
        }

        let files = Array.isArray(data) ? data : (data && data.files) || [];

        const sortKey = args.sort === 'size' ? 'size' : args.sort === 'mtime' ? 'dateModified' : 'name';
        files = files.slice().sort((a, b) => {
          if (sortKey === 'name') return String(a.name).localeCompare(String(b.name));
          return (Number(a[sortKey]) || 0) - (Number(b[sortKey]) || 0);
        });

        const total = files.length;
        const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
        const limit = args.limit == null ? 200 : Math.max(0, Math.floor(Number(args.limit) || 0));
        const page = files.slice(offset, offset + limit);
        return {
          ok: true,
          path: directory,
          files: page,
          total,
          offset,
          limit,
          truncated: offset + page.length < total,
        };
      },
    },
    {
      name: 'scp_read_file',
      description: 'Read a remote file content via SFTP/SCP. Prefer profileId from yaet_profiles, or use profileName, OR pass host/username/password manually.',
      inputSchema: {
        type: 'object',
        properties: {
          ...credentialProperties(),
          path: {
            type: 'string',
            description: 'Remote file path. Must be an absolute path starting with /.',
          },
          offset: {
            type: 'number',
            description: 'Byte offset to start reading from (default: 0). For logs, combine with limit.',
            default: 0,
          },
          limit: {
            type: 'number',
            description: 'Max bytes to return (default/ceiling: maxBytes). Use with offset to page a large file.',
          },
          maxBytes: {
            type: 'number',
            description: 'Hard cap on bytes returned (capped by YAET_MCP_MAX_OUTPUT_BYTES, default 64 KiB).',
          },
        },
        required: ['path'],
      },
      handler: async (args) => {
        const target = requiredAbsolutePath(args.path);
        if (target.error) return target.error;

        const explorer = await resolveExplorer(getMasterKey, createExplorer, options, args);
        const statResult = await statOrError(explorer, target.path);
        if (statResult.error) return statResult.error;
        if (statIsDirectory(statResult.stat)) {
          return scpFailure('PATH_IS_DIRECTORY', `Remote path '${target.path}' is a directory`, {
            path: target.path,
            hint: 'Use scp_list_files to list directories.',
          });
        }

        const cap = maxOutputBytes();
        const requested = Number(args.maxBytes);
        const maxBytes = Number.isFinite(requested) && requested > 0
          ? Math.min(Math.floor(requested), cap)
          : cap;
        const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
        const requestedLimit = Number(args.limit);
        const limit = Number.isFinite(requestedLimit)
          ? Math.min(Math.floor(requestedLimit), maxBytes)
          : maxBytes;

        let readResult;
        try {
          readResult = await explorer.readFileRange(target.path, { offset, limit });
        } catch (err) {
          return scpFailure('READ_FAILED', `Failed to read '${target.path}'`, { path: target.path, hint: err.message });
        }

        const { buffer, totalBytes, offset: start } = readResult;
        const truncated = start + buffer.length < totalBytes;
        const base = {
          ok: true,
          path: target.path,
          offset: start,
          bytesRead: buffer.length,
          totalBytes,
          truncated,
        };

        if (await looksBinary(explorer, target.path, buffer, start, totalBytes)) {
          return {
            ...base,
            binary: true,
            hint: 'File looks binary (NUL byte). Use scp_read_file with a byte offset/limit only if you know the format.',
          };
        }

        const result = { ...base, binary: false, content: buffer.toString('utf-8') };
        if (truncated) {
          result.hint = `Read ${buffer.length} of ${totalBytes} bytes from offset ${start}. Call again with offset=${start + buffer.length} for the next page.`;
        }
        return result;
      },
    },
    {
      name: 'scp_write_file',
      description: 'Write content to a remote file via SFTP/SCP. Prefer profileId from yaet_profiles, or use profileName, OR pass host/username/password manually. Existing files fail atomically with FILE_EXISTS unless overwrite:true is passed.',
      inputSchema: {
        type: 'object',
        properties: {
          ...credentialProperties(),
          path: {
            type: 'string',
            description: 'Remote file path. Must be an absolute path starting with /.',
          },
          content: {
            type: 'string',
            description: 'File content to write',
          },
          overwrite: {
            type: 'boolean',
            description: 'Replace the target file if it already exists. Omit or pass false to create exclusively and fail with FILE_EXISTS.',
            default: false,
          },
        },
        required: ['path', 'content'],
      },
      handler: async (args) => {
        const target = requiredAbsolutePath(args.path);
        if (target.error) return target.error;
        if (args.content == null) {
          return scpFailure('CONTENT_REQUIRED', 'File content is required', { path: target.path });
        }

        const explorer = await resolveExplorer(getMasterKey, createExplorer, options, args);

        const parentError = await ensureParentDirectory(explorer, target.path);
        if (parentError) return parentError;

        const parent = remoteParentDir(target.path);
        const name = remoteBaseName(target.path);
        let targetStat = null;
        try {
          targetStat = await explorer.stat(target.path);
        } catch {
          targetStat = null;
        }

        let overwritten = false;
        if (targetStat) {
          if (statIsDirectory(targetStat)) {
            return scpFailure('TARGET_IS_DIRECTORY', `Remote path '${target.path}' is a directory`, {
              path: target.path,
              parent,
              name,
            });
          }

          if (args.overwrite !== true) {
            return scpFailure('FILE_EXISTS', `Remote file '${target.path}' already exists`, {
              path: target.path,
              parent,
              name,
              hint: 'Pass overwrite:true to replace it.',
            });
          }

          overwritten = true;
        }

        const buffer = Buffer.from(String(args.content), 'utf-8');
        const overwrite = args.overwrite === true;
        try {
          await explorer.writeFile(target.path, buffer, overwrite ? { overwrite: true } : { exclusive: true });
        } catch (err) {
          if (!overwrite && (err.code === 'EEXIST' || err.code === 'FILE_EXISTS' || err.code === 4)) {
            return scpFailure('FILE_EXISTS', `Remote file '${target.path}' already exists`, {
              path: target.path,
              parent,
              name,
              hint: 'Pass overwrite:true to replace it.',
            });
          }
          return scpFailure('WRITE_FAILED', `Failed to write '${target.path}'`, {
            path: target.path,
            parent,
            name,
            hint: err.message,
          });
        }

        return {
          ok: true,
          path: target.path,
          parent,
          name,
          bytesWritten: buffer.length,
          overwritten,
        };
      },
    },
    {
      name: 'scp_delete_file',
      description: 'Delete a remote file via SFTP/SCP. Prefer profileId from yaet_profiles, or use profileName, OR pass host/username/password manually.',
      inputSchema: {
        type: 'object',
        properties: {
          ...credentialProperties(),
          path: {
            type: 'string',
            description: 'Remote file path. Must be an absolute path starting with /. If name is provided, path is treated as the parent directory.',
          },
          name: {
            type: 'string',
            description: 'Optional file name. When provided, path is treated as the parent directory.',
          },
        },
        required: ['path'],
      },
      handler: async (args) => {
        let target;
        if (args.name != null && args.name !== '') {
          const directory = requiredAbsolutePath(args.path);
          if (directory.error) return directory.error;
          const segment = requiredNameSegment(args.name);
          if (segment.error) return segment.error;
          target = { path: joinRemote(directory.path, segment.name) };
        } else {
          target = requiredAbsolutePath(args.path);
          if (target.error) return target.error;
        }

        const explorer = await resolveExplorer(getMasterKey, createExplorer, options, args);

        const statResult = await statOrError(explorer, target.path);
        if (statResult.error) return statResult.error;
        if (statIsDirectory(statResult.stat)) {
          return scpFailure('PATH_IS_DIRECTORY', `Remote path '${target.path}' is a directory`, {
            path: target.path,
            hint: 'Use scp_list_files to inspect directories. This tool deletes files only.',
          });
        }

        const parent = remoteParentDir(target.path);
        const name = remoteBaseName(target.path);

        try {
          await explorer.deleteFiles(parent, [{ name, type: 'file' }]);
        } catch (err) {
          return scpFailure('DELETE_FAILED', `Failed to delete '${target.path}'`, {
            path: target.path,
            parent,
            name,
            hint: err.message,
          });
        }

        return {
          ok: true,
          deleted: {
            path: target.path,
            parent,
            name,
          },
        };
      },
    },
    {
      name: 'scp_stat',
      description: 'Read remote file or directory metadata via SFTP/SCP. Prefer profileId from yaet_profiles, or use profileName, OR pass host/username/password manually.',
      inputSchema: {
        type: 'object',
        properties: {
          ...credentialProperties(),
          path: {
            type: 'string',
            description: 'Remote absolute path starting with /.',
          },
        },
        required: ['path'],
      },
      handler: async (args) => {
        const target = requiredAbsolutePath(args.path);
        if (target.error) return target.error;

        const explorer = await resolveExplorer(getMasterKey, createExplorer, options, args);
        const statResult = await statOrError(explorer, target.path);
        if (statResult.error) return statResult.error;

        return { ok: true, file: fileEntryFromStat(target.path, statResult.stat) };
      },
    },
    {
      name: 'scp_rename',
      description: 'Rename or move a remote file/directory via SFTP/SCP. Prefer profileId from yaet_profiles, or use profileName, OR pass host/username/password manually. Provide absolute target OR newName in the same directory.',
      inputSchema: {
        type: 'object',
        properties: {
          ...credentialProperties(),
          source: {
            type: 'string',
            description: 'Existing remote absolute path starting with /.',
          },
          target: {
            type: 'string',
            description: 'Optional absolute destination path. Takes precedence over newName.',
          },
          newName: {
            type: 'string',
            description: 'Optional new file/directory name inside the source directory. Use this for in-place renames.',
          },
        },
        required: ['source'],
      },
      handler: async (args) => {
        const source = requiredAbsolutePath(args.source);
        if (source.error) return source.error;

        let target;
        if (args.target != null && args.target !== '') {
          target = requiredAbsolutePath(args.target);
          if (target.error) return target.error;
        } else if (args.newName != null && args.newName !== '') {
          const name = String(args.newName);
          if (name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
            return scpFailure('NAME_INVALID', "'newName' must be a single path segment", {
              source: source.path,
              newName: name,
              hint: 'Use target for a different directory, or pass only the new basename.',
            });
          }
          target = { path: joinRemote(remoteParentDir(source.path), name) };
        } else {
          return scpFailure('RENAME_TARGET_REQUIRED', 'Provide absolute target or newName', {
            source: source.path,
          });
        }

        if (target.path === source.path) {
          return scpFailure('TARGET_SAME_AS_SOURCE', 'Source and target are the same path', {
            source: source.path,
            target: target.path,
          });
        }

        const explorer = await resolveExplorer(getMasterKey, createExplorer, options, args);
        const sourceResult = await statOrError(explorer, source.path);
        if (sourceResult.error) return sourceResult.error;

        const parentError = await ensureParentDirectory(explorer, target.path);
        if (parentError) return parentError;

        let targetStat = null;
        try {
          targetStat = await explorer.stat(target.path);
        } catch {
          targetStat = null;
        }
        if (targetStat) {
          return scpFailure('TARGET_EXISTS', `Remote path '${target.path}' already exists`, {
            source: source.path,
            target: target.path,
            hint: 'Delete or choose a different target. scp_rename does not overwrite by default.',
          });
        }

        try {
          await explorer.renamePath(source.path, target.path);
        } catch (err) {
          return scpFailure('RENAME_FAILED', `Failed to rename '${source.path}' to '${target.path}'`, {
            source: source.path,
            target: target.path,
            hint: err.message,
          });
        }

        return {
          ok: true,
          source: source.path,
          target: target.path,
          targetParent: remoteParentDir(target.path),
          targetName: remoteBaseName(target.path),
          movedAcrossDirectories: remoteParentDir(source.path) !== remoteParentDir(target.path),
        };
      },
    },
    {
      name: 'scp_mkdir',
      description: 'Create a remote directory via SFTP/SCP. Prefer profileId from yaet_profiles, or use profileName, OR pass host/username/password manually. Idempotent when recursive and directory already exists.',
      inputSchema: {
        type: 'object',
        properties: {
          ...credentialProperties(),
          path: {
            type: 'string',
            description: 'Remote directory path. Must be an absolute path starting with /.',
          },
          recursive: {
            type: 'boolean',
            description: 'Create missing parent directories (default: true).',
            default: true,
          },
        },
        required: ['path'],
      },
      handler: async (args) => {
        const target = requiredAbsolutePath(args.path);
        if (target.error) return target.error;
        if (target.path === '/') return scpFailure('PATH_IS_ROOT', 'Remote root directory already exists', { path: target.path });

        const explorer = await resolveExplorer(getMasterKey, createExplorer, options, args);

        try {
          const result = await explorer.createDirectory(target.path, args.recursive !== false);
          return {
            ok: true,
            path: target.path,
            parent: remoteParentDir(target.path),
            name: remoteBaseName(target.path),
            created: result.created === true,
          };
        } catch (err) {
          if (err && (err.code === 'EEXIST' || err.code === 4)) {
            return {
              ok: true,
              path: target.path,
              parent: remoteParentDir(target.path),
              name: remoteBaseName(target.path),
              created: false,
            };
          }
          return scpFailure('MKDIR_FAILED', `Failed to create directory '${target.path}'`, {
            path: target.path,
            hint: err.message,
          });
        }
      },
    },
    {
      name: 'scp_chmod',
      description: 'Set remote file or directory permissions via SFTP/SCP using a safe mode whitelist. Prefer profileId from yaet_profiles, or use profileName, OR pass host/username/password manually.',
      inputSchema: {
        type: 'object',
        properties: {
          ...credentialProperties(),
          path: {
            type: 'string',
            description: 'Remote absolute path starting with /.',
          },
          mode: {
            type: 'string',
            description: `Safe octal mode. Allowed: ${Array.from(SAFE_CHMOD_MODES).join(', ')}. Use strings such as '644' or '0755'; 777/666 are rejected.`,
          },
        },
        required: ['path', 'mode'],
      },
      handler: async (args) => {
        const target = requiredAbsolutePath(args.path);
        if (target.error) return target.error;
        if (args.mode == null || args.mode === '') {
          return scpFailure('MODE_REQUIRED', 'A chmod mode is required', {
            path: target.path,
            allowed: Array.from(SAFE_CHMOD_MODES),
          });
        }

        const normalized = normalizeChmodMode(args.mode);
        if (normalized.error) return normalized.error;

        const explorer = await resolveExplorer(getMasterKey, createExplorer, options, args);

        const statResult = await statOrError(explorer, target.path);
        if (statResult.error) return statResult.error;

        try {
          await explorer.chmodFile(target.path, normalized.decimal);
        } catch (err) {
          return scpFailure('CHMOD_FAILED', `Failed to chmod '${target.path}' to '${normalized.mode}'`, {
            path: target.path,
            mode: normalized.mode,
            hint: err.message,
          });
        }

        return {
          ok: true,
          path: target.path,
          mode: normalized.mode,
          file: fileEntryFromStat(target.path, { ...statResult.stat, mode: normalized.decimal }),
        };
      },
    },
  ];
}

module.exports = { createSCPTools, makeExplorer };
