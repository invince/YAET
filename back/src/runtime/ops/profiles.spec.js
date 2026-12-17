const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { encryptString, decryptString } = require('../services/cipherFormat');
const { getAppConfigPath } = require('../services/envConfig');
const { importSshConfig, exportSshConfig } = require('./profiles');

const KEY = 'test-master-key-0123456789';
const getMasterKey = async () => KEY;

let tmp;
let prevHome;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-profiles-'));
  prevHome = process.env.YAET_HOME;
  process.env.YAET_HOME = tmp;
  fs.mkdirSync(path.join(tmp, '.yaet'), { recursive: true });
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.YAET_HOME; else process.env.YAET_HOME = prevHome;
  fs.rmSync(tmp, { recursive: true, force: true });
});

function seedProfiles(profiles) {
  fs.writeFileSync(
    path.join(getAppConfigPath(), 'profiles.json'),
    encryptString(JSON.stringify({ profiles }), KEY),
  );
}

function readProfiles() {
  const raw = fs.readFileSync(path.join(getAppConfigPath(), 'profiles.json'), 'utf8');
  return JSON.parse(decryptString(raw, KEY)).profiles;
}

const CONFIG = `
Host bastion
  HostName jump.example.com
  User ops

Host app1
  HostName 10.0.0.5
  User alice
  Port 2222
  IdentityFile ~/.ssh/id_ed25519
  ProxyJump bastion
`;

test('import creates SSH profiles and resolves ProxyJump by alias', async () => {
  seedProfiles([]);
  const report = await importSshConfig({ text: CONFIG, getMasterKey });
  assert.deepEqual(report.imported.sort(), ['app1', 'bastion']);
  assert.deepEqual(report.unresolvedJumps, []);

  const profiles = readProfiles();
  assert.equal(profiles.length, 2);
  const app = profiles.find((p) => p.name === 'app1');
  assert.equal(app.profileType, 'SSH_TERMINAL');
  assert.equal(app.profileData.SSH_TERMINAL.host, '10.0.0.5');
  assert.equal(app.profileData.SSH_TERMINAL.port, 2222);
  assert.equal(app.profileData.SSH_TERMINAL.login, 'alice');
  assert.equal(app.profileData.SSH_TERMINAL.privateKey, '~/.ssh/id_ed25519');
  const bastion = profiles.find((p) => p.name === 'bastion');
  assert.equal(app.profileData.SSH_TERMINAL.jumperProfileId, bastion.id);
});

test('import skips existing names unless overwrite; dry-run writes nothing', async () => {
  seedProfiles([{
    id: 'keepme', name: 'app1', profileType: 'SSH_TERMINAL',
    profileData: { SSH_TERMINAL: { host: 'old', port: 22, login: 'x' } },
  }]);

  const dry = await importSshConfig({ text: CONFIG, getMasterKey, dryRun: true });
  assert.deepEqual(dry.skipped, ['app1']);
  assert.equal(readProfiles().length, 1);

  const report = await importSshConfig({ text: CONFIG, getMasterKey, overwrite: true });
  assert.deepEqual(report.overwritten, ['app1']);
  const app = readProfiles().find((p) => p.name === 'app1');
  assert.equal(app.id, 'keepme'); // overwrite replaces data, keeps identity
  assert.equal(app.profileData.SSH_TERMINAL.host, '10.0.0.5');
});

test('unresolvable ProxyJump is reported, not guessed', async () => {
  seedProfiles([]);
  const report = await importSshConfig({
    text: 'Host app\n  HostName 10.0.0.9\n  ProxyJump user@jump:2222\n',
    getMasterKey,
  });
  assert.equal(report.unresolvedJumps.length, 1);
  assert.equal(report.unresolvedJumps[0].alias, 'app');
  const app = readProfiles()[0];
  assert.equal(app.profileData.SSH_TERMINAL.jumperProfileId, undefined);
});

test('export renders profiles.json back to ssh-readable blocks', async () => {
  seedProfiles([]);
  await importSshConfig({ text: CONFIG, getMasterKey });
  const text = await exportSshConfig({ getMasterKey });
  assert.match(text, /Host app1/);
  assert.match(text, /HostName 10\.0\.0\.5/);
  assert.match(text, /ProxyJump bastion/);
});
