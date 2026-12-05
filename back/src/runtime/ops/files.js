/**
 * File ops over a connector (SCP/FTP/Samba/local). The connector is resolved by
 * the caller; ops only orchestrate the operation and local-disk download write.
 *
 * Read-only operations accept `{ retry: true }`: a dropped channel under load
 * is a transport failure, not a file error. Mutations are never retried by
 * default because the server may already have applied them.
 */
const fs = require('fs');
const path = require('path');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const TRANSIENT = /(STATUS_PENDING|ECONNRESET|ECONNREFUSED|ECONNABORTED|EPIPE|ETIMEDOUT|Unexpected end event|No response from server|Channel open failure|client is closed|Connection lost)/i;

function isTransient(err) {
  return TRANSIENT.test(`${(err && err.code) || ''} ${(err && err.message) || err || ''}`);
}

async function withRetry(fn, { retry = false, attempts = 2 } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!retry || attempt >= attempts - 1 || !isTransient(err)) throw err;
      await sleep(100);
    }
  }
}

async function listFiles(connector, dirPath, options = {}) {
  return withRetry(() => connector.listFiles(dirPath), options);
}

async function readFile(connector, filePath, options = {}) {
  return withRetry(() => connector.readFile(filePath), options);
}

async function writeFile(connector, filePath, content, options = {}) {
  return connector.writeFile(filePath, Buffer.from(content, 'utf-8'), options);
}

async function deleteFiles(connector, parent, items) {
  return connector.deleteFiles(parent, items);
}

async function renameFile(connector, parent, name, newName) {
  return connector.renameFile(parent, name, newName);
}

async function copyFiles(connector, parent, names, targetPath) {
  return connector.copyFiles(parent, names, targetPath);
}

async function moveFiles(connector, parent, names, targetPath) {
  return connector.moveFiles(parent, names, targetPath);
}

async function createFolder(connector, parent, name) {
  return connector.createFolder(parent, name);
}

async function search(connector, dirPath, pattern, options = {}) {
  const { retry, ...searchOptions } = options;
  return withRetry(() => connector.search(dirPath, pattern, searchOptions), { retry });
}

async function downloadFile(connector, remotePath, localPath) {
  const buffer = await withRetry(() => connector.downloadFile(remotePath), { retry: true });
  if (!localPath) return { buffer };

  const dir = path.dirname(localPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(localPath, buffer);
  return { buffer, savedTo: localPath, size: buffer.length };
}

module.exports = {
  listFiles,
  readFile,
  writeFile,
  deleteFiles,
  renameFile,
  copyFiles,
  moveFiles,
  createFolder,
  search,
  downloadFile,
  withRetry,
};
