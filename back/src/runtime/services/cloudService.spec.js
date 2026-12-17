/**
 * CloudService: item mapping, empty-settings guard, and a real local-git
 * upload/download round trip (no network, temp bare repo).
 * Run: node --test back/src/runtime/services/cloudService.spec.js
 */
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-cloud-'));
const CONFIG_DIR = path.join(tmp, '.yaet');
fs.mkdirSync(CONFIG_DIR, { recursive: true });
process.env.YAET_HOME = tmp;
delete process.env.NODE_ENV;
const home = path.join(tmp, 'home');
fs.mkdirSync(home, { recursive: true });
fs.writeFileSync(path.join(home, '.gitconfig'), '[user]\n\tname = YAET Test\n\temail = yaet-test@example.com\n');
process.env.HOME = home;
process.env.USERPROFILE = home;
// Regression guard: simple-git rejects ambient editor variables, so cloudService
// must not forward the whole process environment to the git child.
process.env.EDITOR = 'vim';

const { CloudService } = require('./cloudService');
const { APP_CONFIG_PATH } = require('./configService');

function fakeLog() {
  const calls = [];
  return {
    calls,
    info: (...a) => calls.push(['info', ...a]),
    warn: (...a) => calls.push(['warn', ...a]),
    error: (...a) => calls.push(['error', ...a]),
  };
}

function git(args, opts = {}) {
  return execFileSync('git', args, { encoding: 'utf8', ...opts });
}

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('getJsonFilesForCloud', () => {
  it('returns an empty list for missing items', () => {
    assert.deepEqual(new CloudService(fakeLog()).getJsonFilesForCloud(null), []);
  });

  it('maps all known item names case-insensitively', () => {
    const files = new CloudService(fakeLog()).getJsonFilesForCloud(
      ['setting', 'Profile', 'SECRET', 'Proxy', 'tunnel'],
    );
    assert.deepEqual(files.map(f => path.basename(f)), [
      'settings.json', 'profiles.json', 'secrets.json', 'proxies.json', 'tunnels.json',
    ]);
    assert.ok(files.every(f => f.startsWith(APP_CONFIG_PATH)));
  });

  it('ignores unknown items', () => {
    assert.deepEqual(new CloudService(fakeLog()).getJsonFilesForCloud(['Unknown']), []);
  });

  it('never carries the execution policy or its grants (#278/#280)', () => {
    // Two separate reasons, both load-bearing:
    //  - a grant is a permission somebody gave on *this* machine; syncing it
    //    would pre-approve actions on another one, which is why #280 rules out
    //    cross-device grants entirely;
    //  - policy.json can lower the floor (headless:"allow", a builtin deny
    //    retuned to allow), so it stays per-machine and must not be copied
    //    around by a backup tool.
    const files = new CloudService(fakeLog()).getJsonFilesForCloud(
      ['Policy', 'policy', 'policy.json', 'PolicyGrants', 'policy.grants.json', 'Grants', 'grant'],
    );
    assert.deepEqual(files, []);
  });
});

describe('empty settings', () => {
  it('upload reports a missing cloud setting', async () => {
    const res = await new CloudService(fakeLog()).upload(null, null, null);
    assert.deepEqual(res, { succeed: false, ok: [], ko: ['no cloud setting found'] });
  });

  it('download reports a missing cloud setting', async () => {
    const res = await new CloudService(fakeLog()).download(null, null, null);
    assert.deepEqual(res, { succeed: false, ok: [], ko: ['no cloud setting found'] });
  });
});

describe('local git round trip', () => {
  it('uploads then downloads settings.json through a bare repo', async () => {
    const bare = path.join(tmp, 'remote.git');
    git(['init', '--bare', '--initial-branch=main', bare]);

    const localFile = path.join(CONFIG_DIR, 'settings.json');
    fs.writeFileSync(localFile, JSON.stringify({ v: 1 }));
    const svc = new CloudService(fakeLog());
    const cloud = { url: bare, items: ['Setting'], login: 'u', password: 'p' };

    const up = await svc.upload(cloud, null, null);
    assert.equal(up.succeed, true, JSON.stringify(up.ko));
    assert.ok(up.ok.includes('+settings.json'));
    assert.ok(up.ok.includes('pushed'));

    const remote = JSON.parse(git(['--git-dir', bare, 'show', 'main:settings.json']));
    assert.deepEqual(remote, { v: 1 });

    fs.writeFileSync(localFile, JSON.stringify({ v: 2 }));
    // E2: local now diverges from the remote, so a plain download refuses;
    // force-remote is the explicit "remote wins" decision.
    const refused = await svc.download(cloud, null, null);
    assert.equal(refused.succeed, false);
    assert.equal(refused.requiresDecision, true);
    assert.deepEqual(refused.plan.diverged, ['settings.json']);
    assert.deepEqual(JSON.parse(fs.readFileSync(localFile, 'utf8')), { v: 2 }, 'local file must be untouched');

    const down = await svc.download(cloud, null, null, { strategy: 'force-remote' });
    assert.equal(down.succeed, true, JSON.stringify(down.ko));
    assert.ok(down.ok.includes('<->settings.json'));
    assert.deepEqual(JSON.parse(fs.readFileSync(localFile, 'utf8')), { v: 1 });
  });

  it('upload refuses to overwrite a diverged remote without force-local', async () => {
    const bare = path.join(tmp, 'remote2.git');
    git(['init', '--bare', '--initial-branch=main', bare]);
    const localFile = path.join(CONFIG_DIR, 'settings.json');
    fs.writeFileSync(localFile, JSON.stringify({ v: 'local' }));
    const svc = new CloudService(fakeLog());
    const cloud = { url: bare, items: ['Setting'], login: 'u', password: 'p' };

    const up1 = await svc.upload(cloud, null, null);
    assert.equal(up1.succeed, true, JSON.stringify(up1.ko));

    fs.writeFileSync(localFile, JSON.stringify({ v: 'changed' }));
    const refused = await svc.upload(cloud, null, null);
    assert.equal(refused.succeed, false);
    assert.equal(refused.requiresDecision, true);
    assert.deepEqual(refused.plan.diverged, ['settings.json']);
    assert.deepEqual(
      JSON.parse(git(['--git-dir', bare, 'show', 'main:settings.json'])),
      { v: 'local' }, 'remote must be untouched after a refused upload',
    );

    const forced = await svc.upload(cloud, null, null, { strategy: 'force-local' });
    assert.equal(forced.succeed, true, JSON.stringify(forced.ko));
    assert.deepEqual(
      JSON.parse(git(['--git-dir', bare, 'show', 'main:settings.json'])),
      { v: 'changed' },
    );

    // Symmetry with the download backup: the pre-overwrite remote tip is a
    // pushed tag, so the old content is one `git checkout <tag>` away.
    const backupTag = forced.ok.find((line) => line.startsWith('tag yaet-backup-'));
    assert.ok(backupTag, `expected a backup tag in the ok list: ${JSON.stringify(forced.ok)}`);
    const tagName = backupTag.slice('tag '.length);
    assert.deepEqual(
      JSON.parse(git(['--git-dir', bare, 'show', `${tagName}:settings.json`])),
      { v: 'local' }, 'the tag must point at the pre-overwrite remote content',
    );
  });

  it('download keeps every backup generation instead of deleting the old one', async () => {
    const bare = path.join(tmp, 'remote3.git');
    git(['init', '--bare', '--initial-branch=main', bare]);
    const localFile = path.join(CONFIG_DIR, 'settings.json');
    fs.writeFileSync(localFile, JSON.stringify({ gen: 1 }));
    const svc = new CloudService(fakeLog());
    const cloud = { url: bare, items: ['Setting'], login: 'u', password: 'p' };
    assert.equal((await svc.upload(cloud, null, null)).succeed, true);

    fs.writeFileSync(localFile, JSON.stringify({ gen: 2 }));
    assert.equal((await svc.download(cloud, null, null, { strategy: 'force-remote' })).succeed, true);
    fs.writeFileSync(localFile, JSON.stringify({ gen: 3 }));
    assert.equal((await svc.download(cloud, null, null, { strategy: 'force-remote' })).succeed, true);

    const backupRoot = path.join(CONFIG_DIR, 'backup');
    const generations = fs.readdirSync(backupRoot);
    assert.ok(generations.length >= 2, `expected >=2 backup generations, got ${generations.join(',')}`);
  });

  it('plan() reports per-file state without writing anything', async () => {
    const bare = path.join(tmp, 'remote4.git');
    git(['init', '--bare', '--initial-branch=main', bare]);
    const localFile = path.join(CONFIG_DIR, 'settings.json');
    fs.writeFileSync(localFile, JSON.stringify({ v: 1 }));
    const svc = new CloudService(fakeLog());
    const cloud = { url: bare, items: ['Setting'], login: 'u', password: 'p' };
    assert.equal((await svc.upload(cloud, null, null)).succeed, true);

    fs.writeFileSync(localFile, JSON.stringify({ v: 2 }));
    const plan = await svc.plan(cloud, null, null);
    assert.deepEqual(plan.diverged, ['settings.json']);
    assert.equal(plan.files[0].state, 'diverged');
    assert.deepEqual(JSON.parse(fs.readFileSync(localFile, 'utf8')), { v: 2 });
  });

  it('reports a clone failure without throwing', async () => {
    const res = await new CloudService(fakeLog()).upload(
      { url: path.join(tmp, 'does-not-exist.git'), items: ['Setting'], login: 'u', password: 's3cret' },
      null, null,
    );
    assert.equal(res.succeed, false);
    assert.ok(res.ko.length >= 1);
  });
});
