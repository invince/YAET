/**
 * Published contract for remote (SFTP/SSH) path helpers.
 *
 * This module is part of runtime/interfaces/**, the only part of the runtime
 * that plugins (file explorer / terminal connector) are allowed to import.
 * It is a pure re-export — do NOT write implementation here. The functions
 * live in runtime/exec/pathUtil (internal implementation) and are re-exported
 * by name so the contract surface stays explicit and reviewable.
 *
 * Run: node --test back/src/runtime/exec/pathUtil.spec.js
 */
const pathUtil = require('../exec/pathUtil');

module.exports = {
  normalizeRemotePath: pathUtil.normalizeRemotePath,
  isAbsoluteRemotePath: pathUtil.isAbsoluteRemotePath,
  remoteDir: pathUtil.remoteDir,
  remoteParentDir: pathUtil.remoteParentDir,
  remoteBaseName: pathUtil.remoteBaseName,
  joinRemote: pathUtil.joinRemote,
};
