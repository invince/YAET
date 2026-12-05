/**
 * Built-in AI file tools (scp/ftp/samba). These are AI-only because they call
 * `runtime.getConnector(profileId)` and enforce the AI download sandbox.
 * MCP/ACP use runtime/tools/shared/scp.js instead.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const filesOps = require('../../ops/files');

const AI_DOWNLOAD_DIR_DEFAULT = path.join(os.homedir(), 'yaet-downloads');
const AI_DOWNLOAD_INLINE_MAX_BYTES = 512 * 1024;
const AI_READ_DEFAULT_MAX_BYTES = 128 * 1024;
const AI_READ_MIN_MAX_BYTES = 1024;
const AI_READ_HARD_MAX_BYTES = 1024 * 1024;

function expandHome(p) {
  const s = String(p || '');
  return s.startsWith('~/') ? path.join(os.homedir(), s.slice(2)) : s;
}

function downloadBaseDir(sessionContext) {
  return expandHome(sessionContext?.downloadDir || AI_DOWNLOAD_DIR_DEFAULT);
}

function resolveSandboxedPath(localPath, baseDir) {
  const base = expandHome(baseDir || AI_DOWNLOAD_DIR_DEFAULT);
  let p = String(localPath || '');
  if (p.startsWith('~/')) p = path.join(os.homedir(), p.slice(2));
  const abs = path.isAbsolute(p) ? path.normalize(p) : path.join(base, p);
  const resolved = path.resolve(abs);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) {
    throw new Error(`localPath outside allowed directory (${base}): ${localPath}`);
  }
  return resolved;
}

function clampReadMaxBytes(v) {
  const n = Number(v) || AI_READ_DEFAULT_MAX_BYTES;
  return Math.min(AI_READ_HARD_MAX_BYTES, Math.max(AI_READ_MIN_MAX_BYTES, n));
}

function createFileHandlers({ getConnector, sessionContext } = {}) {
  if (typeof getConnector !== 'function') throw new Error('getConnector is required');

  const withConnector = async (profileId, fn) => fn(await getConnector(profileId));

  async function readTextFile(args) {
    return withConnector(args.profileId, async (connector) => {
      const buf = await filesOps.readFile(connector, args.path);
      if (buf.includes(0)) {
        throw new Error(`'${args.path}' looks binary (${buf.length} bytes). Use *_download_file with localPath to fetch it.`);
      }
      const cap = clampReadMaxBytes(args.maxBytes);
      if (buf.length > cap) {
        return {
          content: buf.subarray(0, cap).toString('utf-8'),
          truncated: true,
          totalBytes: buf.length,
          hint: `Output truncated to ${cap} bytes. Use *_download_file with localPath, then read it back in chunks via local_execute.`,
        };
      }
      return { content: buf.toString('utf-8'), truncated: false, totalBytes: buf.length };
    });
  }

  async function downloadFile(args) {
    return withConnector(args.profileId, async (connector) => {
      const dlBase = downloadBaseDir(sessionContext);
      if (args.localPath) {
        const target = resolveSandboxedPath(args.localPath, dlBase);
        const res = await filesOps.downloadFile(connector, args.path, target);
        return { savedTo: res.savedTo, size: res.size };
      }
      const res = await filesOps.downloadFile(connector, args.path);
      const buffer = res.buffer;
      if (buffer.length > AI_DOWNLOAD_INLINE_MAX_BYTES) {
        throw new Error(`File too large for inline return (${buffer.length} bytes > ${AI_DOWNLOAD_INLINE_MAX_BYTES}). Retry with localPath inside ${dlBase} to save it to disk.`);
      }
      const filename = args.path.split('/').pop() || args.path;
      return { content: buffer.toString('base64'), encoding: 'base64', filename };
    });
  }

  return {
    scp_list_files: (args) => withConnector(args.profileId, (c) => filesOps.listFiles(c, args.path)),
    ftp_list_files: (args) => withConnector(args.profileId, (c) => filesOps.listFiles(c, args.path)),
    samba_list_files: (args) => withConnector(args.profileId, (c) => filesOps.listFiles(c, args.path)),

    scp_read_file: readTextFile,
    ftp_read_file: readTextFile,
    samba_read_file: readTextFile,

    scp_write_file: (args) => withConnector(args.profileId, (c) => filesOps.writeFile(c, args.path, args.content, { overwrite: true })),
    ftp_write_file: (args) => withConnector(args.profileId, (c) => filesOps.writeFile(c, args.path, args.content, { overwrite: true })),
    samba_write_file: (args) => withConnector(args.profileId, (c) => filesOps.writeFile(c, args.path, args.content, { overwrite: true })),

    scp_delete_files: (args) => withConnector(args.profileId, (c) => filesOps.deleteFiles(c, args.path, args.items)),
    ftp_delete_files: (args) => withConnector(args.profileId, (c) => filesOps.deleteFiles(c, args.path, args.items)),
    samba_delete_files: (args) => withConnector(args.profileId, (c) => filesOps.deleteFiles(c, args.path, args.items)),

    scp_rename_file: (args) => withConnector(args.profileId, (c) => filesOps.renameFile(c, args.path, args.name, args.newName)),
    ftp_rename_file: (args) => withConnector(args.profileId, (c) => filesOps.renameFile(c, args.path, args.name, args.newName)),
    samba_rename_file: (args) => withConnector(args.profileId, (c) => filesOps.renameFile(c, args.path, args.name, args.newName)),

    scp_copy_files: (args) => withConnector(args.profileId, (c) => filesOps.copyFiles(c, args.path, args.names, args.targetPath)),
    ftp_copy_files: (args) => withConnector(args.profileId, (c) => filesOps.copyFiles(c, args.path, args.names, args.targetPath)),
    samba_copy_files: (args) => withConnector(args.profileId, (c) => filesOps.copyFiles(c, args.path, args.names, args.targetPath)),

    scp_move_files: (args) => withConnector(args.profileId, (c) => filesOps.moveFiles(c, args.path, args.names, args.targetPath)),
    ftp_move_files: (args) => withConnector(args.profileId, (c) => filesOps.moveFiles(c, args.path, args.names, args.targetPath)),
    samba_move_files: (args) => withConnector(args.profileId, (c) => filesOps.moveFiles(c, args.path, args.names, args.targetPath)),

    scp_create_folder: (args) => withConnector(args.profileId, (c) => filesOps.createFolder(c, args.path, args.name)),
    ftp_create_folder: (args) => withConnector(args.profileId, (c) => filesOps.createFolder(c, args.path, args.name)),
    samba_create_folder: (args) => withConnector(args.profileId, (c) => filesOps.createFolder(c, args.path, args.name)),

    scp_search_files: (args) => withConnector(args.profileId, (c) => filesOps.search(c, args.path, args.searchString, {
      caseSensitive: args.caseSensitive,
      showHiddenItems: args.showHiddenItems,
    })),
    ftp_search_files: (args) => withConnector(args.profileId, (c) => filesOps.search(c, args.path, args.searchString, {
      caseSensitive: args.caseSensitive,
      showHiddenItems: args.showHiddenItems,
    })),
    samba_search_files: (args) => withConnector(args.profileId, (c) => filesOps.search(c, args.path, args.searchString, {
      caseSensitive: args.caseSensitive,
      showHiddenItems: args.showHiddenItems,
    })),

    scp_download_file: downloadFile,
    ftp_download_file: downloadFile,
    samba_download_file: downloadFile,
  };
}

module.exports = { createFileHandlers };
