/**
 * File ops over a connector (SCP/FTP/Samba/local). The connector is resolved by
 * the caller; ops only orchestrate the operation and local-disk download write.
 */
const fs = require('fs');
const path = require('path');

async function listFiles(connector, dirPath) {
  return connector.listFiles(dirPath);
}

async function readFile(connector, filePath) {
  return connector.readFile(filePath);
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
  return connector.search(dirPath, pattern, options);
}

async function downloadFile(connector, remotePath, localPath) {
  const buffer = await connector.downloadFile(remotePath);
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
};
