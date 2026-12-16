/**
 * Profile ops — list/search profiles and resolve SSH credentials.
 *
 * Also owns OpenSSH config import/export (roadmap A4): a human migration
 * path, so manual connection fields are fine here — the agent surface's
 * MANUAL_CREDENTIALS_FORBIDDEN rule does not apply (same distinction as the
 * CLI known-hosts pin). Import writes profiles.json through ConfigService
 * (atomic tmp/.bak) re-encrypted with the caller's master key.
 */
const crypto = require('crypto');
const { resolveConfig, listSSHProfiles, loadProfiles } = require('../credentials/credentialResolver');
const { parseSshConfig, serializeSshConfig } = require('../services/sshConfig');
const { encryptString } = require('../services/cipherFormat');
{}

async function listProfiles(runtime, keyword) {
  return runtime.listProfiles(keyword);
}

async function listSshProfiles(getMasterKey) {
  return listSSHProfiles(getMasterKey);
}

async function resolveProfileConfig(args, getMasterKey) {
  return resolveConfig(args, getMasterKey);
}

function newProfileId() {
  return Math.random().toString(36).substring(2) + crypto.randomBytes(3).toString('hex');
}

function candidateToProfile(candidate, jumperProfileId) {
  const ssh = {
    host: candidate.hostName,
    port: candidate.port || 22,
    authType: 'login',
  };
  if (candidate.user) ssh.login = candidate.user;
  if (candidate.identityFile) ssh.privateKey = candidate.identityFile;
  if (jumperProfileId) ssh.jumperProfileId = jumperProfileId;
  return {
    id: newProfileId(),
    name: candidate.alias,
    comment: 'Imported from ~/.ssh/config',
    icon: 'terminal',
    category: 'TERMINAL',
    profileType: 'SSH_TERMINAL',
    group: '',
    tags: [],
    proxyId: '',
    favoritePaths: [],
    isNew: true,
    profileData: { SSH_TERMINAL: ssh },
  };
}

/**
 * Import parsed ssh_config candidates into profiles.json.
 * Existing names are skipped unless overwrite (then their SSH_TERMINAL data
 * is replaced in place, keeping the profile id). ProxyJump naming another
 * imported/existing profile becomes jumperProfileId; an unresolvable jump
 * target is reported, never guessed.
 */
async function importSshConfig({ text, getMasterKey, overwrite = false, dryRun = false, save = null }) {
  const candidates = parseSshConfig(text);
  let profiles = [];
  try {
    profiles = await loadProfiles(getMasterKey);
  } catch (err) {
    if (!/ENOENT|no such file/i.test(err.message || '')) throw err;
    profiles = []; // no profiles.json yet — start fresh
  }
  const byName = new Map(profiles.map((p) => [p.name, p]));

  const report = { imported: [], skipped: [], overwritten: [], unresolvedJumps: [], dryRun: !!dryRun };
  const planned = new Map(); // alias -> profile object (new or existing target)

  for (const candidate of candidates) {
    const existing = byName.get(candidate.alias);
    if (existing && !overwrite) {
      report.skipped.push(candidate.alias);
      planned.set(candidate.alias, existing);
      continue;
    }
    const profile = candidateToProfile(candidate, null);
    if (existing) {
      profile.id = existing.id;
      const idx = profiles.indexOf(existing);
      if (!dryRun) profiles[idx] = profile;
      planned.set(candidate.alias, profile);
      report.overwritten.push(candidate.alias);
    } else {
      if (!dryRun) profiles.push(profile);
      planned.set(candidate.alias, profile);
      byName.set(candidate.alias, profile);
      report.imported.push(candidate.alias);
    }
  }

  // Second pass: resolve jumps now that every alias has a profile/id.
  for (const candidate of candidates) {
    if (!candidate.proxyJump) continue;
    const jumpTarget = planned.get(candidate.proxyJump.split(',')[0].trim());
    const profile = planned.get(candidate.alias);
    if (jumpTarget && profile && jumpTarget !== profile) {
      profile.profileData.SSH_TERMINAL.jumperProfileId = jumpTarget.id;
    } else if (profile) {
      report.unresolvedJumps.push({ alias: candidate.alias, proxyJump: candidate.proxyJump });
    }
  }

  if (!dryRun && (report.imported.length || report.overwritten.length)) {
    const write = save || (async (data) => {
      const { ConfigService } = require('../services/configService');
      const { getAppConfigPath } = require('../services/envConfig');
      const svc = new ConfigService(console);
      svc.configPath = getAppConfigPath(); // module caches at load; YAET_HOME may differ
      const key = await getMasterKey();
      await svc.save('profiles.json', encryptString(JSON.stringify(data), key), true);
    });
    await write({ profiles });
  }
  return report;
}

async function exportSshConfig({ getMasterKey }) {
  const profiles = await loadProfiles(getMasterKey);
  const byId = new Map(profiles.map((p) => [p.id, p]));
  return serializeSshConfig(profiles, (id) => {
    const jump = byId.get(id);
    return jump ? jump.name : null;
  });
}

module.exports = { listProfiles, listSshProfiles, resolveProfileConfig, importSshConfig, exportSshConfig };
