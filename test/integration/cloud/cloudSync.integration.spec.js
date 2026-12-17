/**
 * Integration: settings sync round-trips through a disposable Git remote
 * (GitHub #303, TestPlanManual.md §7).
 *
 * Not a unit test. CloudService is the production class and the remote is a
 * real bare repository served by git-http-backend over smart HTTP with Basic
 * auth (test/integration/docker-compose.cloud.yml). Two isolated YAET_HOMEs run
 * in separate processes, because APP_CONFIG_PATH is resolved once at require
 * time: the first uploads encrypted settings/profile/secret fixtures, the
 * second is clean and downloads them back. The remote commit is inspected with
 * a real `git clone` and the restored files are decrypted, so "the file was
 * copied" is never confused with "the data survived".
 *
 * Run in containers (the git-remote service is in the overlay):
 *   npm run test:integration:cloud
 */
const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const { encryptString, decryptString } = require('../../../back/src/runtime/services/cipherFormat');

const GIT_URL = process.env.YAET_IT_GIT_URL || 'http://git-remote:8080/repo.git';
const GIT_USER = process.env.YAET_IT_GIT_USER || 'gituser';
const GIT_PASSWORD = process.env.YAET_IT_GIT_PASSWORD || 'gitpass';
const MASTER_KEY = 'yaet-integration-master';

const UPLOAD_HOME = '/tmp/yaet-cloud-upload';
const DOWNLOAD_HOME = '/tmp/yaet-cloud-download';
const BAD_AUTH_HOME = '/tmp/yaet-cloud-bad-auth';
const CHILD = path.join(__dirname, 'cloudSync.child.js');
const ITEMS = ['Setting', 'Profile', 'Secret'];

const FIXTURES = {
  'settings.json': { theme: 'dark', language: 'en', terminalFontSize: 13 },
  'profiles.json': {
    profiles: [{
      id: 'it-cloud-profile',
      name: 'integration-cloud-ssh',
      profileType: 'SSH_TERMINAL',
      profileData: { SSH_TERMINAL: { host: 'sshd', port: 22, authType: 'secret', secretId: 'it-cloud-secret' } },
    }],
  },
  'secrets.json': {
    secrets: [{
      id: 'it-cloud-secret',
      secretType: 'LOGIN_PASSWORD',
      login: 'tester',
      password: 'integration-only-password',
    }],
  },
};

function homeWithGitIdentity(home) {
  const gitHome = path.join(home, 'home');
  fs.mkdirSync(gitHome, { recursive: true });
  fs.writeFileSync(
    path.join(gitHome, '.gitconfig'),
    '[user]\n\tname = YAET Integration\n\temail = yaet-integration@example.invalid\n',
  );
  return gitHome;
}

function writeEncryptedFixtures(home) {
  const configDir = path.join(home, '.yaet');
  fs.mkdirSync(configDir, { recursive: true });
  const written = {};
  for (const [name, value] of Object.entries(FIXTURES)) {
    const encrypted = encryptString(JSON.stringify(value), MASTER_KEY);
    fs.writeFileSync(path.join(configDir, name), encrypted);
    written[name] = encrypted;
  }
  return written;
}

function runSync(home, action, password = GIT_PASSWORD, items = ITEMS, strategy = '') {
  const result = spawnSync(process.execPath, [CHILD], {
    encoding: 'utf8',
    timeout: 120000,
    env: {
      ...process.env,
      YAET_HOME: home,
      HOME: homeWithGitIdentity(home),
      GIT_TERMINAL_PROMPT: '0',
      YAET_IT_GIT_ACTION: action,
      YAET_IT_GIT_URL: GIT_URL,
      YAET_IT_GIT_USER: GIT_USER,
      YAET_IT_GIT_PASSWORD: password,
      YAET_IT_GIT_ITEMS: JSON.stringify(items),
      YAET_IT_GIT_STRATEGY: strategy,
    },
  });
  let response;
  try {
    response = JSON.parse(result.stdout);
  } catch {
    throw new Error(`child produced no JSON (status ${result.status}): ${result.stdout}\n${result.stderr}`);
  }
  return { response, status: result.status, stderr: result.stderr };
}

function cloneRemote(destination) {
  const authed = GIT_URL.replace('://', `://${encodeURIComponent(GIT_USER)}:${encodeURIComponent(GIT_PASSWORD)}@`);
  execFileSync('git', ['clone', '--quiet', authed, destination], {
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
}

/**
 * The git-remote container persists between runs. E2 refuses to overwrite a
 * diverged remote (and the ciphertext differs every run), so a stale repo
 * would fail the first upload. Clear its tracked files so each run starts from
 * a known state; a fresh/empty remote is already fine and left alone.
 */
function resetRemote() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-cloud-reset-'));
  const authed = GIT_URL.replace('://', `://${encodeURIComponent(GIT_USER)}:${encodeURIComponent(GIT_PASSWORD)}@`);
  const env = {...process.env, GIT_TERMINAL_PROMPT: '0'};
  try {
    const clone = spawnSync('git', ['clone', '--quiet', authed, dir], {env, stdio: ['ignore', 'ignore', 'ignore']});
    if (clone.status !== 0) return; // unreachable remote: the real test reports it
    if (spawnSync('git', ['-C', dir, 'rev-parse', '--verify', 'HEAD']).status !== 0) return; // empty repo
    execFileSync('git', ['-C', dir, 'config', 'user.name', 'YAET Integration']);
    execFileSync('git', ['-C', dir, 'config', 'user.email', 'yaet-integration@example.invalid']);
    execFileSync('git', ['-C', dir, 'rm', '-r', '-q', '--ignore-unmatch', '.']);
    execFileSync('git', ['-C', dir, 'commit', '-q', '-m', 'reset for integration run']);
    execFileSync('git', ['-C', dir, 'push', '-q', 'origin', 'HEAD:main'], {env});
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
}

before(() => {
  for (const home of [UPLOAD_HOME, DOWNLOAD_HOME, BAD_AUTH_HOME]) {
    fs.rmSync(home, { recursive: true, force: true });
    fs.mkdirSync(home, { recursive: true });
  }
  resetRemote();
});

describe('settings sync against a disposable Git remote', () => {
  it('uploads encrypted fixtures, restores them into a clean YAET_HOME, and rejects a bad password', () => {
    const uploaded = writeEncryptedFixtures(UPLOAD_HOME);

    const up = runSync(UPLOAD_HOME, 'upload');
    assert.equal(up.response.succeed, true, JSON.stringify(up.response.ko));
    for (const name of Object.keys(FIXTURES)) {
      assert.ok(up.response.ok.includes(`+${name}`), `upload ok list is missing +${name}: ${JSON.stringify(up.response.ok)}`);
    }
    assert.ok(up.response.ok.includes('pushed'));

    const remoteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-cloud-remote-'));
    cloneRemote(remoteDir);

    const tracked = execFileSync('git', ['-C', remoteDir, 'ls-files'], { encoding: 'utf8' })
      .trim().split('\n').filter(Boolean).sort();
    assert.deepEqual(tracked, Object.keys(FIXTURES).sort());
    assert.equal(
      execFileSync('git', ['-C', remoteDir, 'log', '-1', '--pretty=%s'], { encoding: 'utf8' }).trim(),
      'Sync JSON files',
    );
    for (const [name, encrypted] of Object.entries(uploaded)) {
      assert.equal(fs.readFileSync(path.join(remoteDir, name), 'utf8'), encrypted, `${name} differs in the remote commit`);
    }
    assert.ok(
      !fs.readFileSync(path.join(remoteDir, 'secrets.json'), 'utf8').includes('integration-only-password'),
      'secrets.json must be ciphertext in the remote',
    );

    const down = runSync(DOWNLOAD_HOME, 'download');
    assert.equal(down.response.succeed, true, JSON.stringify(down.response.ko));
    for (const name of Object.keys(FIXTURES)) {
      assert.ok(down.response.ok.includes(`<->${name}`), `download ok list is missing <->${name}: ${JSON.stringify(down.response.ok)}`);
    }

    for (const [name, expected] of Object.entries(FIXTURES)) {
      const restored = fs.readFileSync(path.join(DOWNLOAD_HOME, '.yaet', name), 'utf8');
      assert.equal(restored, uploaded[name], `${name} was not restored byte-identically`);
      assert.deepEqual(JSON.parse(decryptString(restored, MASTER_KEY)), expected, `${name} does not decrypt to the fixture`);
    }

    // E2: a local edit that differs from the remote must NOT be overwritten
    // silently. The default download refuses with a plan and leaves the local
    // file alone; force-remote is the explicit decision and keeps a backup.
    const editedPath = path.join(DOWNLOAD_HOME, '.yaet', 'settings.json');
    const edited = encryptString(JSON.stringify({ theme: 'edited-locally' }), MASTER_KEY);
    fs.writeFileSync(editedPath, edited);

    const refused = runSync(DOWNLOAD_HOME, 'download');
    assert.equal(refused.response.succeed, false, 'a diverged download must be refused');
    assert.equal(refused.response.requiresDecision, true);
    assert.deepEqual(refused.response.plan.diverged, ['settings.json']);
    assert.equal(fs.readFileSync(editedPath, 'utf8'), edited, 'refused download must not touch the local file');

    const forced = runSync(DOWNLOAD_HOME, 'download', GIT_PASSWORD, ITEMS, 'force-remote');
    assert.equal(forced.response.succeed, true, JSON.stringify(forced.response.ko));
    assert.deepEqual(
      JSON.parse(decryptString(fs.readFileSync(editedPath, 'utf8'), MASTER_KEY)),
      FIXTURES['settings.json'],
      'force-remote must restore the remote copy',
    );
    const backupDirs = fs.readdirSync(path.join(DOWNLOAD_HOME, '.yaet', 'backup'));
    assert.ok(backupDirs.length >= 1, 'force-remote must keep a backup of the replaced files');

    const bad = runSync(BAD_AUTH_HOME, 'download', 'definitely-wrong-password');
    assert.equal(bad.response.succeed, false, 'a wrong password must not succeed');
    assert.ok(bad.response.ko.length >= 1, 'a failed auth must report an error');
    assert.ok(
      !bad.response.ko.join(' ').includes('definitely-wrong-password'),
      `the password must be masked in the error: ${JSON.stringify(bad.response.ko)}`,
    );
  });
});
