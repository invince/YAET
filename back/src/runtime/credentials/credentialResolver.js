/**
 * YAET credential resolver — pure JS, no native modules (no keytar/electron).
 * Reads encrypted profiles.json / secrets.json from the env-aware config dir
 * (~/.yaet in production, ~/.yaet-debug under NODE_ENV=development).
 * Master key source is injected via getMasterKey callback.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { getAppConfigPath } = require('../services/envConfig');
const { decryptString } = require('../services/cipherFormat');

const PLAINTEXT_PASSWORD_ENV = 'YAET_MCP_ALLOW_PLAINTEXT';

function isPlaintextAllowed() {
  const raw = process.env[PLAINTEXT_PASSWORD_ENV];
  if (raw == null) return false;
  const value = String(raw).trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes';
}

async function decryptFile(filename, getMasterKey) {
  const file = path.join(getAppConfigPath(), filename);
  const raw = fs.readFileSync(file, 'utf8');
  const masterKey = await getMasterKey();
  const dec = decryptString(raw, masterKey);
  if (!dec) throw new Error(`Failed to decrypt ${filename} (wrong master key?)`);
  return JSON.parse(dec);
}

async function loadProfiles(getMasterKey) {
  const data = await decryptFile('profiles.json', getMasterKey);
  return data.profiles || [];
}

async function loadSecrets(getMasterKey) {
  const data = await decryptFile('secrets.json', getMasterKey);
  const map = {};
  for (const s of data.secrets || []) map[s.id] = s;
  return map;
}

async function findProfileByName(name, getMasterKey) {
  try {
    return await findProfileByRef(name, getMasterKey, { sshOnly: false });
  } catch (e) {
    if (/not found/.test(e.message)) return null;
    throw e;
  }
}

function isSSHProfile(profile) {
  return !!(profile && profile.profileData && profile.profileData.SSH_TERMINAL && profile.profileData.SSH_TERMINAL.host);
}

function formatProfileCandidate(profile) {
  return `${profile.name} (${profile.id})`;
}

function listProfileCandidates(profiles, limit = 8) {
  const names = profiles.map(formatProfileCandidate);
  if (names.length <= limit) return names.join(', ') || '(none)';
  const shown = names.slice(0, limit).join(', ');
  return `${shown}, ... (+${names.length - limit} more)`;
}

function withCandidates(error, profiles) {
  error.candidates = profiles.map((profile) => ({ name: profile.name, id: profile.id }));
  return error;
}

async function findProfileByRef(ref, getMasterKey, options = {}) {
  const sshOnly = !!options.sshOnly;
  const query = String(ref == null ? '' : ref).trim();
  if (!query) {
    throw new Error('Profile id or name is required');
  }

  const profiles = await loadProfiles(getMasterKey);
  const candidateProfiles = sshOnly ? profiles.filter(isSSHProfile) : profiles;
  const exactId = profiles.find((profile) => String(profile.id) === query);
  if (exactId) {
    if (sshOnly && !isSSHProfile(exactId)) {
      throw withCandidates(new Error(`Profile '${query}' is not an SSH profile`), candidateProfiles);
    }
    return exactId;
  }

  const exactNames = profiles.filter((profile) => profile.name === query);
  if (exactNames.length === 1) {
    if (sshOnly && !isSSHProfile(exactNames[0])) {
      throw withCandidates(new Error(`Profile '${query}' is not an SSH profile`), candidateProfiles);
    }
    return exactNames[0];
  }
  if (exactNames.length > 1) {
    const matches = sshOnly ? exactNames.filter(isSSHProfile) : exactNames;
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw withCandidates(
        new Error(`Profile name '${query}' is ambiguous: ${listProfileCandidates(matches)}`),
        matches,
      );
    }
  }

  const lowerQuery = query.toLowerCase();
  const prefixMatches = profiles.filter((profile) => {
    const name = String(profile.name == null ? '' : profile.name).toLowerCase();
    return name.startsWith(lowerQuery) || String(profile.id).startsWith(query);
  });
  const matches = sshOnly ? prefixMatches.filter(isSSHProfile) : prefixMatches;
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw withCandidates(
      new Error(`Profile '${query}' is ambiguous: ${listProfileCandidates(matches)}`),
      matches,
    );
  }

  throw withCandidates(
    new Error(`Profile '${query}' not found. Available: ${listProfileCandidates(candidateProfiles)}`),
    candidateProfiles,
  );
}

function assertProfileConnectionArgs(args) {
  for (const field of ['host', 'port', 'username', 'password', 'privateKey']) {
    if (Object.hasOwn(args, field)) {
      const error = new Error('Manual SSH connection fields are not allowed; use profileId or profileName.');
      error.code = 'MANUAL_CREDENTIALS_FORBIDDEN';
      throw error;
    }
  }
}

async function resolveAgentProfileConfig(args, getMasterKey) {
  assertProfileConnectionArgs(args);
  if (!args.profileId && !args.profileName) {
    const error = new Error('Provide profileId or profileName.');
    error.code = 'PROFILE_REQUIRED';
    throw error;
  }
  return resolveConfig(args, getMasterKey);
}

async function resolveConfig(args, getMasterKey) {
  const profileRef = args.profileId || args.profileName;
  if (profileRef) {
    const p = await findProfileByRef(profileRef, getMasterKey, { sshOnly: true });
    const sh = p.profileData && p.profileData.SSH_TERMINAL;
    if (!sh || !sh.host) throw new Error(`Profile '${profileRef}' is not an SSH profile`);

    const config = { host: sh.host, port: sh.port || 22 };
    config.profileId = p.id;
    config.profileName = p.name;

    const authType = sh.authType || 'login';
    if (authType === 'secret' && sh.secretId) {
      const secrets = await loadSecrets(getMasterKey);
      const sec = secrets[sh.secretId];
      if (!sec) throw new Error(`Secret not found for profile '${p.name}'`);
      const secretType = sec.secretType || '';
      if (secretType === 'SSH_KEY' || secretType === 'ssh_key') {
        if (sec.login) config.username = sec.login;
        config.privateKey = (sec.key || '').replace(/\\n/g, '\n');
        if (sec.passphrase) config.passphrase = sec.passphrase;
      } else {
        if (sec.login) config.username = sec.login;
        if (sec.password) config.password = sec.password;
      }
    } else {
      if (sh.login) config.username = sh.login;
      if (sh.password) config.password = sh.password;
    }
    if (!config.username) throw new Error(`No username resolved for profile '${p.name}'`);

    if (sh.privateKey) {
      const keyPath = path.resolve(sh.privateKey.replace(/^~/, os.homedir()));
      config.privateKey = fs.readFileSync(keyPath, 'utf8');
    }
    return config;
  }

  const { host, port = 22, username, password, privateKey } = args;
  if (!host || !username) throw new Error('Provide either profileId/profileName or host+username');
  const config = { host, port, username };
  if (password) {
    if (!isPlaintextAllowed()) {
      const error = new Error(
        'Manual plaintext password is not allowed; use a YAET profileName instead of manual host/username/password',
      );
      error.code = 'PLAINTEXT_PASSWORD_FORBIDDEN';
      throw error;
    }
    config.password = password;
  }
  if (privateKey) {
    if (privateKey.includes('-----BEGIN')) {
      config.privateKey = privateKey;
    } else {
      const keyPath = path.resolve(privateKey.replace(/^~/, os.homedir()));
      config.privateKey = fs.readFileSync(keyPath, 'utf8');
    }
  }
  return config;
}

async function listSSHProfiles(getMasterKey) {
  const profiles = await loadProfiles(getMasterKey);
  return profiles
    .filter(isSSHProfile)
    .map(p => ({
      id: p.id,
      name: p.name,
      type: p.profileType,
    }));
}

module.exports = { resolveConfig, resolveAgentProfileConfig, assertProfileConnectionArgs, listSSHProfiles, findProfileByRef, findProfileByName, isSSHProfile, loadProfiles };
