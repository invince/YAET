const path = require('path');
const { FileExplorerRuntimeApi } = require('../../../back/src/runtime/interfaces/fileExplorerRuntimeApi');

/**
 * Split the profile's SHARE_PATH into the server and the share name.
 *
 * The profile form has no separate host field: SHARE_PATH carries
 * `<host>/<share>` (or a UNC `\\host\share`). Older configs may also carry the
 * host on its own field with a bare share name, so accept all three.
 */
function splitShareLocation(sharePath, fallbackHost) {
  const raw = String(sharePath || '').trim();
  let host = fallbackHost || '';
  let share = raw;

  const unc = raw.match(/^\\\\+([^\\]+)\\+?(.*)$/) || raw.match(/^\/\/([^/]+)\/?(.*)$/);
  if (unc) {
    host = unc[1] || host;
    share = unc[2] || '';
  } else if (raw.includes('/')) {
    const parts = raw.split('/').filter(Boolean);
    if (parts.length > 1) {
      host = host || parts[0];
      share = parts.slice(1).join('/');
    } else {
      share = parts[0] || '';
    }
  }
  return { host, share: share.replace(/^\\+/, '').replace(/\\+$/, '') };
}

function normalizeSambaConfig(config) {
  const out = { ...(config || {}) };
  const { host, share } = splitShareLocation(out.share, out.host);
  out.host = host;
  out.share = share;
  if (!out.domain) out.domain = 'WORKGROUP';
  return out;
}

/** Relative path inside the share, in the forward-slash form the client wants. */
function toRelative(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
}

// @winlinux/smb2 and @winlinux/auth are ESM-only. The plugin backend is
// CommonJS, so load them lazily through dynamic import (once per process).
let smbModules;
function loadSmbModules() {
  if (!smbModules) {
    smbModules = Promise.all([import('@winlinux/smb2'), import('@winlinux/auth')])
      .then(([smb, auth]) => ({ connect: smb.connect, createAuthProvider: auth.createAuthProvider }));
  }
  return smbModules;
}

/**
 * Adapt one SMBSession to the small client surface the explorer methods use.
 * The session is bound to a single share; every path is relative to it.
 */
function bindShare(session, share) {
  async function removeDirectory(dir) {
    const target = toRelative(dir);
    let entries;
    try {
      entries = await session.list(share, target);
    } catch (error) {
      if (error && (error.name === 'SmbNotFoundError' || error.code === 'ENOENT')) {
        throw new Error('Folder does not exist');
      }
      throw error;
    }
    for (const entry of entries) {
      const child = target ? `${target}/${entry.name}` : entry.name;
      if (entry.isDirectory) await removeDirectory(child);
      else await session.deleteFile(share, child);
    }
    await session.deleteDirectory(share, target);
  }

  return {
    async readdir(dir, opts) {
      const entries = await session.list(share, toRelative(dir));
      const mapped = entries.map(e => ({
        name: e.name,
        isDirectory: () => e.isDirectory,
        size: Number(e.sizeBytes),
        mtime: e.mtime,
      }));
      return opts && opts.stats ? mapped : mapped.map(e => e.name);
    },
    readFile(file) {
      return session.readFile(share, toRelative(file));
    },
    writeFile(file, data) {
      return session.writeFile(share, toRelative(file), data);
    },
    async mkdir(dir, recursive) {
      const target = toRelative(dir);
      if (!recursive) return session.mkdir(share, target);
      let current = '';
      for (const segment of target.split('/').filter(Boolean)) {
        current = current ? `${current}/${segment}` : segment;
        try {
          await session.mkdir(share, current);
        } catch (error) {
          // mkdir is not "create if missing": an existing directory is fine.
          try {
            const stat = await session.stat(share, current);
            if (stat.isDirectory) continue;
          } catch { /* fall through to the original error */ }
          throw error;
        }
      }
    },
    async exists(target) {
      try {
        await session.stat(share, toRelative(target));
        return true;
      } catch (error) {
        if (error && (error.name === 'SmbNotFoundError' || error.code === 'ENOENT')) return false;
        throw error;
      }
    },
    unlink(file) {
      return session.deleteFile(share, toRelative(file));
    },
    rmdir(dir) {
      // Recursive on purpose: the explorer's "delete folder" removes the whole
      // tree, matching the old patched client.
      return removeDirectory(dir);
    },
    rename(from, to) {
      return session.rename(share, toRelative(from), toRelative(to));
    },
    disconnect() {
      return session.close();
    },
  };
}

class SambaFileExplorer extends FileExplorerRuntimeApi {
  constructor(log, config) {
    super();
    this.log = log;
    this.config = normalizeSambaConfig(config);
  }

  _fixPath(p) {
    if (!p) return '';
    let s = p;
    if (s.endsWith('/')) s = s.slice(0, -1);
    if (s.startsWith('/')) s = s.slice(1);
    return s;
  }

  async _withSamba(callback) {
    const { connect, createAuthProvider } = await loadSmbModules();
    const { host, share } = this.config;
    if (!host || !share) {
      throw new Error('Samba connection needs a host and a share (fill SHARE_PATH as <host>/<share>)');
    }
    const session = await connect({
      host,
      port: this.config.port || 445,
      authProvider: createAuthProvider('ntlm'),
      credentials: {
        username: this.config.username || '',
        password: this.config.password || '',
        domain: this.config.domain || 'WORKGROUP',
      },
    });
    const smbClient = bindShare(session, share);
    try {
      return await callback(smbClient);
    } finally {
      await smbClient.disconnect();
    }
  }

  async _list(smbClient, pathParam, names) {
    let files = await smbClient.readdir(pathParam, { stats: true });
    if (names) {
      files = files.filter(f => names.includes(f.name));
    }
    if (!files) return [];
    return files.map(f => ({
      name: f.name,
      type: f.isDirectory() ? 'folder' : 'file',
      isFile: !f.isDirectory(),
      size: f.size,
      dateModified: f.mtime,
    }));
  }

  async _copyDirectory(smbClient, sourceDir, targetDir) {
    await smbClient.mkdir(targetDir, true);
    const items = await smbClient.readdir(sourceDir, { stats: true });
    for (const item of items) {
      const src = path.posix.join(sourceDir, item.name);
      const dst = path.posix.join(targetDir, item.name);
      if (item.isDirectory()) {
        await this._copyDirectory(smbClient, src, dst);
      } else {
        const content = await smbClient.readFile(src);
        await smbClient.writeFile(dst, content);
      }
    }
  }

  async _avoidDuplicateName(smbClient, targetFilePathOg) {
    let fp = targetFilePathOg;
    const dir = path.posix.dirname(fp);
    const ext = path.posix.extname(fp);
    const base = path.posix.basename(fp, ext);
    let idx = 1;
    while (await smbClient.exists(fp)) {
      fp = dir === '.' ? `${base}_${idx}${ext}` : path.posix.join(dir, `${base}_${idx}${ext}`);
      idx++;
    }
    return fp;
  }

  async listFiles(pathParam) {
    return this._withSamba(async (smbClient) => {
      return { files: await this._list(smbClient, pathParam || '') };
    });
  }

  async readFile(filePath) {
    return this._withSamba(async (smbClient) => {
      return await smbClient.readFile(filePath);
    });
  }

  async writeFile(remotePath, data, options) {
    return this._withSamba(async (smbClient) => {
      if (options && options.overwrite === false) {
        remotePath = await this._avoidDuplicateName(smbClient, remotePath);
      }
      await smbClient.writeFile(remotePath, data);
      return { path: remotePath };
    });
  }

  async deleteFiles(pathParam, items) {
    pathParam = this._fixPath(pathParam);
    return this._withSamba(async (smbClient) => {
      for (const item of items) {
        const abs = path.posix.join(pathParam, item.name);
        if (item.type === 'folder') {
          await smbClient.rmdir(abs);
        } else {
          await smbClient.unlink(abs);
        }
      }
      return { files: await this._list(smbClient, pathParam) };
    });
  }

  async renameFile(pathParam, name, newName) {
    pathParam = this._fixPath(pathParam);
    return this._withSamba(async (smbClient) => {
      await smbClient.rename(path.posix.join(pathParam, name), path.posix.join(pathParam, newName));
      return { files: await this._list(smbClient, pathParam) };
    });
  }

  async copyFiles(pathParam, names, targetPath) {
    pathParam = this._fixPath(pathParam);
    targetPath = this._fixPath(targetPath);
    return this._withSamba(async (smbClient) => {
      for (const name of names) {
        const srcPath = path.posix.join(pathParam, name);
        const dstPath = await this._avoidDuplicateName(smbClient, path.posix.join(targetPath, name));
        let srcIsDir = false;
        try {
          const stat = await smbClient.readdir(srcPath, { stats: true });
          srcIsDir = true;
        } catch { /* inferred not dir */ }
        if (srcIsDir) {
          await this._copyDirectory(smbClient, srcPath, dstPath);
        } else {
          const content = await smbClient.readFile(srcPath);
          await smbClient.writeFile(dstPath, content);
        }
      }
      return { files: await this._list(smbClient, targetPath) };
    });
  }

  async moveFiles(pathParam, names, targetPath) {
    pathParam = this._fixPath(pathParam);
    targetPath = this._fixPath(targetPath);
    return this._withSamba(async (smbClient) => {
      for (const name of names) {
        const srcPath = path.posix.join(pathParam, name);
        const dstPath = await this._avoidDuplicateName(smbClient, path.posix.join(targetPath, name));
        try {
          await smbClient.rename(srcPath, dstPath);
        } catch {
          const content = await smbClient.readFile(srcPath);
          await smbClient.writeFile(dstPath, content);
          await smbClient.unlink(srcPath);
        }
      }
      return { files: await this._list(smbClient, targetPath) };
    });
  }

  async createFolder(pathParam, name) {
    pathParam = this._fixPath(pathParam);
    return this._withSamba(async (smbClient) => {
      const newPath = path.posix.join(pathParam, name);
      const exists = await smbClient.exists(newPath);
      if (exists) {
        return { error: { code: 416, message: 'folder already exists' } };
      }
      await smbClient.mkdir(newPath, true);
      return { files: await this._list(smbClient, newPath) };
    });
  }

  async search(pathParam, searchString, options) {
    pathParam = this._fixPath(pathParam);
    return this._withSamba(async (smbClient) => {
      const files = await smbClient.readdir(pathParam, { stats: true });
      const flags = (options && options.caseSensitive) ? '' : 'i';
      const escaped = require('lodash').escapeRegExp(searchString).replace(/\\\*/g, '.*');
      const regex = new RegExp(escaped, flags);
      const filtered = files.filter(f => {
        const hidden = f.name.startsWith('.');
        return (options && options.showHiddenItems || !hidden) && regex.test(f.name);
      }).map(f => ({
        name: f.name,
        type: f.isDirectory() ? 'folder' : 'file',
        size: f.size,
        modifyTime: f.mtime,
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

module.exports = { SambaFileExplorer, splitShareLocation };
