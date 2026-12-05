/**
 * Credential resolver: profile lookup, SSH config resolution, plaintext gate.
 * Run: node --test back/src/runtime/credentials/credentialResolver.spec.js
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const CryptoJS = require('crypto-js');

const {
  resolveConfig,
  listSSHProfiles,
  findProfileByRef,
  findProfileByName,
  isSSHProfile,
} = require('./credentialResolver');

const MASTER = 'credential-spec-master';
let tmp;
let configDir;
let keyPath;
const saved = {};

function encrypt(obj) {
  return CryptoJS.AES.encrypt(JSON.stringify(obj), MASTER).toString();
}

function getMasterKey() {
  return Promise.resolve(MASTER);
}

const PROFILES = [
  {
    id: 'p1', name: 'alpha', profileType: 'SSH',
    profileData: { SSH_TERMINAL: { host: 'a.example', port: 2222, login: 'alice', password: 'pw' } },
  },
  {
    id: 'p2', name: 'beta', profileType: 'SSH',
    profileData: { SSH_TERMINAL: { host: 'b.example', authType: 'secret', secretId: 'sec1' } },
  },
  {
    id: 'p3', name: 'beta', profileType: 'SSH',
    profileData: { SSH_TERMINAL: { host: 'c.example' } },
  },
  {
    id: 'p4', name: 'ftp-only', profileType: 'FTP',
    profileData: { FTP: { host: 'ftp.example' } },
  },
  {
    id: 'p5', name: 'keyed', profileType: 'SSH',
    profileData: { SSH_TERMINAL: { host: 'd.example', authType: 'secret', secretId: 'sec2', login: 'bob' } },
  },
  {
    id: 'p6', name: 'inline-key', profileType: 'SSH',
    profileData: { SSH_TERMINAL: { host: 'e.example', login: 'eve', privateKey: '@KEY_PATH@' } },
  },
  {
    id: 'p7', name: 'missing-secret', profileType: 'SSH',
    profileData: { SSH_TERMINAL: { host: 'f.example', authType: 'secret', secretId: 'nope' } },
  },
  {
    id: 'p8', name: 'no-user', profileType: 'SSH',
    profileData: { SSH_TERMINAL: { host: 'g.example' } },
  },
];

const SECRETS = {
  secrets: [
    { id: 'sec1', secretType: 'LOGIN_PASSWORD', login: 'u1', password: 's1' },
    { id: 'sec2', secretType: 'SSH_KEY', login: 'u2', key: '-----BEGIN KEY-----\\nDATA\\n', passphrase: 'pp' },
  ],
};

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-cred-'));
  configDir = path.join(tmp, '.yaet');
  fs.mkdirSync(configDir, { recursive: true });
  keyPath = path.join(tmp, 'id_key');
  fs.writeFileSync(keyPath, 'FILE-KEY-DATA\n');

  const profiles = PROFILES.map(p => JSON.parse(JSON.stringify(p).replace('@KEY_PATH@', keyPath)));
  fs.writeFileSync(path.join(configDir, 'profiles.json'), encrypt({ profiles }));
  fs.writeFileSync(path.join(configDir, 'secrets.json'), encrypt(SECRETS));

  saved.NODE_ENV = process.env.NODE_ENV;
  saved.YAET_HOME = process.env.YAET_HOME;
  saved.YAET_MCP_ALLOW_PLAINTEXT = process.env.YAET_MCP_ALLOW_PLAINTEXT;
  delete process.env.NODE_ENV;
  delete process.env.YAET_MCP_ALLOW_PLAINTEXT;
  process.env.YAET_HOME = tmp;
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe('isSSHProfile', () => {
  it('requires an SSH_TERMINAL host', () => {
    assert.equal(isSSHProfile({ profileData: { SSH_TERMINAL: { host: 'h' } } }), true);
    assert.equal(isSSHProfile({ profileData: { SSH_TERMINAL: {} } }), false);
    assert.equal(isSSHProfile({ profileData: { FTP: { host: 'h' } } }), false);
    assert.equal(isSSHProfile(null), false);
  });
});

describe('findProfileByRef', () => {
  it('matches an exact id', async () => {
    assert.equal((await findProfileByRef('p1', getMasterKey)).name, 'alpha');
  });

  it('matches a unique exact name', async () => {
    assert.equal((await findProfileByRef('alpha', getMasterKey)).id, 'p1');
  });

  it('rejects an ambiguous exact name', async () => {
    await assert.rejects(findProfileByRef('beta', getMasterKey), /ambiguous/);
  });

  it('matches a unique prefix', async () => {
    assert.equal((await findProfileByRef('alph', getMasterKey)).id, 'p1');
  });

  it('reports not found with candidates', async () => {
    await assert.rejects(findProfileByRef('zzz', getMasterKey), /not found/);
    assert.equal(await findProfileByName('zzz', getMasterKey), null);
  });

  it('rejects a non-SSH profile in sshOnly mode', async () => {
    await assert.rejects(
      findProfileByRef('p4', getMasterKey, { sshOnly: true }),
      /not an SSH profile/,
    );
  });

  it('requires a non-empty ref', async () => {
    await assert.rejects(findProfileByRef('  ', getMasterKey), /required/);
  });
});

describe('listSSHProfiles', () => {
  it('returns only profiles with an SSH host', async () => {
    const list = await listSSHProfiles(getMasterKey);
    assert.ok(list.length >= 1);
    assert.ok(!list.some(p => p.id === 'p4'));
    assert.deepEqual(list.find(p => p.id === 'p1'), { id: 'p1', name: 'alpha', type: 'SSH' });
  });
});

describe('resolveConfig', () => {
  it('resolves an inline-login profile', async () => {
    const c = await resolveConfig({ profileId: 'p1' }, getMasterKey);
    assert.equal(c.host, 'a.example');
    assert.equal(c.port, 2222);
    assert.equal(c.username, 'alice');
    assert.equal(c.password, 'pw');
    assert.equal(c.profileId, 'p1');
    assert.equal(c.profileName, 'alpha');
  });

  it('resolves a secret login/password', async () => {
    const c = await resolveConfig({ profileId: 'p2' }, getMasterKey);
    assert.equal(c.username, 'u1');
    assert.equal(c.password, 's1');
  });

  it('resolves an SSH key secret and unescapes newlines', async () => {
    const c = await resolveConfig({ profileId: 'p5' }, getMasterKey);
    assert.equal(c.username, 'u2');
    assert.equal(c.privateKey, '-----BEGIN KEY-----\nDATA\n');
    assert.equal(c.passphrase, 'pp');
  });

  it('reads a profile privateKey file', async () => {
    const c = await resolveConfig({ profileId: 'p6' }, getMasterKey);
    assert.equal(c.privateKey, 'FILE-KEY-DATA\n');
  });

  it('errors on a missing secret', async () => {
    await assert.rejects(resolveConfig({ profileId: 'p7' }, getMasterKey), /Secret not found/);
  });

  it('errors when no username is resolved', async () => {
    await assert.rejects(resolveConfig({ profileId: 'p8' }, getMasterKey), /No username resolved/);
  });

  it('supports manual host+username without a password', async () => {
    const c = await resolveConfig({ host: 'h', username: 'u' }, getMasterKey);
    assert.deepEqual(c, { host: 'h', port: 22, username: 'u' });
  });

  it('forbids a manual plaintext password by default', async () => {
    await assert.rejects(
      resolveConfig({ host: 'h', username: 'u', password: 'p' }, getMasterKey),
      (err) => err.code === 'PLAINTEXT_PASSWORD_FORBIDDEN',
    );
  });

  it('allows a manual plaintext password when explicitly enabled', async () => {
    process.env.YAET_MCP_ALLOW_PLAINTEXT = 'yes';
    const c = await resolveConfig({ host: 'h', username: 'u', password: 'p' }, getMasterKey);
    assert.equal(c.password, 'p');
  });

  it('keeps an inline manual private key', async () => {
    const key = '-----BEGIN KEY-----\nabc';
    const c = await resolveConfig({ host: 'h', username: 'u', privateKey: key }, getMasterKey);
    assert.equal(c.privateKey, key);
  });

  it('reads a manual private key path', async () => {
    const c = await resolveConfig({ host: 'h', username: 'u', privateKey: keyPath }, getMasterKey);
    assert.equal(c.privateKey, 'FILE-KEY-DATA\n');
  });

  it('requires host and username for manual config', async () => {
    await assert.rejects(resolveConfig({ host: 'h' }, getMasterKey), /host\+username/);
  });
});
