/**
 * Profile ops — list/search profiles and resolve SSH credentials.
 */
const { resolveConfig, listSSHProfiles } = require('../credentials/credentialResolver');

async function listProfiles(runtime, keyword) {
  return runtime.listProfiles(keyword);
}

async function listSshProfiles(getMasterKey) {
  return listSSHProfiles(getMasterKey);
}

async function resolveProfileConfig(args, getMasterKey) {
  return resolveConfig(args, getMasterKey);
}

module.exports = { listProfiles, listSshProfiles, resolveProfileConfig };
