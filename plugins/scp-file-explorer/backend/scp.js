const SftpClient = require('ssh2-sftp-client');
const _ = require('lodash');
const { FileExplorerRuntimeApi } = require('../../../back/src/runtime/interfaces/fileExplorerRuntimeApi');
const { normalizeRemotePath, remoteDir, remoteParentDir, remoteBaseName, joinRemote } = require('../../../back/src/runtime/interfaces/remotePath');

// A dropped SFTP channel (sshd closing one connection mid-read under a burst)
// surfaces as one of these. Only read-only operations are retried; a mutation
// may already have reached the server and must not be replayed.
const TRANSIENT_SFTP_ERROR = /(ECONNRESET|ECONNREFUSED|ECONNABORTED|EPIPE|ETIMEDOUT|Unexpected end event|No response from server|Channel open failure|client is closed|Connection lost)/i;

function isTransientSftpError(err) {
  const text = `${(err && err.code) || ''} ${(err && err.message) || err || ''}`;
  return TRANSIENT_SFTP_ERROR.test(text);
}

class ScpFileExplorer extends FileExplorerRuntimeApi {
  constructor(log, sshConfig) {
    super();
    this.log = log;
    this.sshConfig = sshConfig;
  }

  async _withSftp(callback, { retry = false } = {}) {
    const attempt = async () => {
      const config = { ...this.sshConfig };
      if (!config.debug) {
        config.debug = (msg) => {
          if (msg.includes('Error') || msg.includes('Warning')) {
            this.log.debug(`SFTP Debug: ${msg}`);
          }
        };
      }
      const sftp = new SftpClient();
      try {
        await sftp.connect(config);
        return await callback(sftp);
      } finally {
        // The channel may already be gone; never mask the original error.
        try { await sftp.end(); } catch { /* ignore */ }
      }
    };

    try {
      return await attempt();
    } catch (err) {
      if (!retry || !isTransientSftpError(err)) throw err;
      this.log.warn?.(`SFTP transient error, retrying once: ${err.message}`);
      return attempt();
    }
  }

  /** Read-only SFTP work: safe to retry once on a dropped channel. */
  _withSftpRead(callback) {
    return this._withSftp(callback, { retry: true });
  }

  async _list(sftp, pathParam, names) {
    let files = await sftp.list(pathParam);
    if (names) {
      files = files.filter(f => names.includes(f.name));
    }
    return files.map(f => ({
      name: f.name,
      type: f.type === 'd' ? 'folder' : 'file',
      isFile: f.type !== 'd',
      size: f.size,
      dateModified: f.modifyTime,
    }));
  }

  async _avoidDuplicateName(sftp, targetFilePathOg) {
    let targetFilePath = targetFilePathOg;
    const dir = remoteParentDir(targetFilePathOg);
    const base = remoteBaseName(targetFilePathOg);
    const dot = base.lastIndexOf('.');
    const ext = dot > 0 ? base.slice(dot) : '';
    const stem = dot > 0 ? base.slice(0, dot) : base;
    let idx = 1;
    while (await sftp.exists(targetFilePath)) {
      targetFilePath = joinRemote(dir, `${stem}_${idx}${ext}`);
      idx++;
    }
    return targetFilePath;
  }

  async _copyDirectory(sftp, sourcePath, targetPath) {
    await sftp.mkdir(targetPath, true);
    const items = await sftp.list(sourcePath);
    for (const item of items) {
      const src = joinRemote(sourcePath, item.name);
      const dst = joinRemote(targetPath, item.name);
      if (item.type === 'd') {
        await this._copyDirectory(sftp, src, dst);
      } else {
        await sftp.rcopy(src, dst);
      }
    }
  }

  async listFiles(pathParam) {
    return this._withSftpRead(async (sftp) => {
      return { files: await this._list(sftp, normalizeRemotePath(pathParam || '/')) };
    });
  }

  async readFile(filePath) {
    return this._withSftpRead(async (sftp) => {
      return sftp.get(filePath);
    });
  }

  async stat(filePath) {
    return this._withSftpRead(async (sftp) => {
      const st = await sftp.stat(filePath);
      return {
        size: st.size,
        mode: st.mode,
        modifyTime: st.modifyTime,
        isDirectory: st.isDirectory,
        isFile: st.isFile,
        isSymbolicLink: st.isSymbolicLink,
      };
    });
  }

  /**
   * Read only a byte range [offset, offset+limit) of a file. `offset` and the
   * returned offsets are BYTES, not characters. Reads the file's stat first so
   * callers know totalBytes and can detect truncation without pulling the file.
   */
  async readFileRange(filePath, opts = {}) {
    const offset = Math.max(0, Number(opts.offset) || 0);
    const limit = opts.limit == null ? null : Math.max(0, Number(opts.limit) || 0);

    return this._withSftpRead(async (sftp) => {
      const st = await sftp.stat(filePath);
      const totalBytes = st.size;
      const start = Math.min(offset, totalBytes);
      const end = limit == null
        ? totalBytes - 1
        : Math.min(totalBytes - 1, start + limit - 1);

      if (totalBytes === 0 || start > end) {
        return { buffer: Buffer.alloc(0), totalBytes, offset: start };
      }

      const buffer = await sftp.get(filePath, undefined, {
        readStreamOptions: { start, end },
      });
      return { buffer, totalBytes, offset: start };
    });
  }

  async writeFile(remotePath, data, options) {
    return this._withSftp(async (sftp) => {
      if (options && options.exclusive) {
        await sftp.put(data, remotePath, { writeStreamOptions: { flags: 'wx' } });
        return { path: remotePath };
      }
      if (options && options.overwrite === false) {
        remotePath = await this._avoidDuplicateName(sftp, remotePath);
      }
      await sftp.put(data, remotePath);
      return { path: remotePath };
    });
  }

  async deleteFiles(pathParam, items) {
    return this._withSftp(async (sftp) => {
      const dir = remoteDir(pathParam || '/');
      for (const item of items) {
        const abs = joinRemote(dir, item.name);
        if (item.type === 'folder') {
          await sftp.rmdir(abs, true);
        } else {
          await sftp.delete(abs);
        }
      }
      return { files: await this._list(sftp, dir) };
    });
  }

  async renameFile(pathParam, name, newName) {
    return this._withSftp(async (sftp) => {
      const dir = remoteDir(pathParam || '/');
      await sftp.rename(joinRemote(dir, name), joinRemote(dir, newName));
      return { files: await this._list(sftp, dir) };
    });
  }

  async renamePath(source, target) {
    return this._withSftp(async (sftp) => {
      await sftp.rename(source, target);
      return { source, target };
    });
  }

  async createDirectory(path, recursive = true) {
    return this._withSftp(async (sftp) => {
      if (await sftp.exists(path)) {
        const stats = await sftp.stat(path);
        if (stats.isDirectory) return { path, created: false };
        throw Object.assign(new Error(`Remote path '${path}' exists and is not a directory`), { code: 'ENOTDIR' });
      }
      await sftp.mkdir(path, recursive !== false);
      return { path, created: true };
    });
  }

  async chmodFile(path, mode) {
    return this._withSftp(async (sftp) => {
      const numericMode = typeof mode === 'number' ? mode : Number.parseInt(String(mode), 8);
      await sftp.chmod(path, numericMode);
      const stats = await sftp.stat(path);
      return { path, mode: numericMode.toString(8).padStart(4, '0') };
    });
  }

  async copyFiles(pathParam, names, targetPath) {
    return this._withSftp(async (sftp) => {
      const dir = remoteDir(pathParam || '/');
      const targetDir = remoteDir(targetPath || '/');
      for (const name of names) {
        const srcPath = joinRemote(dir, name);
        const dstPath = await this._avoidDuplicateName(sftp, joinRemote(targetDir, name));
        const stats = await sftp.stat(srcPath);
        if (stats.isDirectory) {
          await this._copyDirectory(sftp, srcPath, dstPath);
        } else {
          await sftp.rcopy(srcPath, dstPath);
        }
      }
      return { files: await this._list(sftp, targetDir, names) };
    });
  }

  async moveFiles(pathParam, names, targetPath) {
    return this._withSftp(async (sftp) => {
      const dir = remoteDir(pathParam || '/');
      const targetDir = remoteDir(targetPath || '/');
      if (targetDir !== dir) {
        for (const name of names) {
          const srcPath = joinRemote(dir, name);
          const dstPath = await this._avoidDuplicateName(sftp, joinRemote(targetDir, name));
          const stats = await sftp.stat(srcPath);
          if (stats.isDirectory) {
            await this._copyDirectory(sftp, srcPath, dstPath);
            await sftp.rmdir(srcPath, true);
          } else {
            await sftp.rcopy(srcPath, dstPath);
            await sftp.delete(srcPath);
          }
        }
      }
      return { files: await this._list(sftp, targetDir, names) };
    });
  }

  async createFolder(pathParam, name) {
    return this._withSftp(async (sftp) => {
      const newPath = joinRemote(pathParam || '/', name);
      if (await sftp.exists(newPath)) {
        return { error: { code: 416, message: 'folder already exists' } };
      }
      await sftp.mkdir(newPath, true);
      return { files: await this._list(sftp, newPath) };
    });
  }

  async search(pathParam, searchString, options) {
    return this._withSftpRead(async (sftp) => {
      const files = await sftp.list(normalizeRemotePath(pathParam || '/'));
      const regexFlags = (options && options.caseSensitive) ? '' : 'i';
      const escaped = _.escapeRegExp(searchString).replace(/\\\*/g, '.*');
      const regex = new RegExp(escaped, regexFlags);
      const filtered = files.filter(f => {
        const hidden = f.name.startsWith('.');
        return (options && options.showHiddenItems || !hidden) && regex.test(f.name);
      }).map(f => ({
        name: f.name,
        type: f.type === '-' ? 'file' : 'folder',
        size: f.size,
        modifyTime: f.modifyTime,
        accessTime: f.accessTime,
      }));
      return { files: filtered };
    });
  }

  async uploadFile(remotePath, data, options) {
    return this.writeFile(remotePath, data, options);
  }

  async downloadFile(remotePath) {
    return this.readFile(remotePath);
  }
}

module.exports = { ScpFileExplorer };
