const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  compareVersions,
  loadCurrentVersion,
  parseUpgradeArgs,
  debArch,
  pickDebAssetUrl,
  debInstallHint,
  resolveRelease,
  replaceAppImage,
} = require('./upgrade');

test('compareVersions orders semver correctly', () => {
  assert.strictEqual(compareVersions('7.6.0', '7.6.0'), 0);
  assert.ok(compareVersions('7.6.1', '7.6.0') > 0);
  assert.ok(compareVersions('7.6.0', '7.6.1') < 0);
  assert.ok(compareVersions('10.0.0', '9.9.9') > 0);
  assert.ok(compareVersions('7.6', '7.6.0') === 0); // missing tail counts as 0
  assert.ok(compareVersions('v7.6.0'.replace(/^v/, ''), '7.6.0') === 0);
});

test('compareVersions orders prereleases below the stable release', () => {
  assert.ok(compareVersions('8.2.0-beta.1', '8.2.0-beta.2') < 0);
  assert.ok(compareVersions('8.2.0-beta.2', '8.2.0') < 0);
  assert.ok(compareVersions('8.2.0', '8.2.0-beta.9') > 0);
  assert.ok(compareVersions('8.2.0-beta.1', '8.1.0') > 0);
  assert.ok(compareVersions('8.2.0-alpha.1', '8.2.0-beta.1') < 0);
  assert.strictEqual(compareVersions('8.2.0-beta.1', '8.2.0-beta.1'), 0);
});

test('loadCurrentVersion reads the package manifest', () => {
  const v = loadCurrentVersion();
  assert.ok(/^\d+\.\d+\.\d+/.test(v), `unexpected version: ${v}`);
});

test('replaceAppImage writes atomically and leaves no temp file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-upgrade-'));
  const target = path.join(dir, 'YetAnotherElectronTerm.AppImage');
  fs.writeFileSync(target, Buffer.from('old-binary'));
  try {
    replaceAppImage(target, Buffer.from('new-binary'));
    assert.strictEqual(fs.readFileSync(target, 'utf8'), 'new-binary');
    const mode = fs.statSync(target).mode & 0o777;
    assert.strictEqual(mode, 0o755);
    assert.strictEqual(fs.readdirSync(dir).length, 1, 'temp file must not linger');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseUpgradeArgs accepts --check and ignores Electron switches', () => {
  assert.deepStrictEqual(parseUpgradeArgs([]), { checkOnly: false, channel: 'stable' });
  assert.deepStrictEqual(parseUpgradeArgs(['--check']), { checkOnly: true, channel: 'stable' });
  // Root installs must pass --no-sandbox; it rides along with our own argv.
  assert.deepStrictEqual(parseUpgradeArgs(['--check', '--no-sandbox']), { checkOnly: true, channel: 'stable' });
  assert.deepStrictEqual(
    parseUpgradeArgs(['--no-sandbox', '--ozone-platform=headless', '--disable-gpu']),
    { checkOnly: false, channel: 'stable' },
  );
});

test('parseUpgradeArgs selects the update channel', () => {
  assert.deepStrictEqual(parseUpgradeArgs(['--channel', 'beta']), { checkOnly: false, channel: 'beta' });
  assert.deepStrictEqual(parseUpgradeArgs(['--channel=beta', '--check']), { checkOnly: true, channel: 'beta' });
  assert.deepStrictEqual(parseUpgradeArgs(['--channel', 'stable']), { checkOnly: false, channel: 'stable' });
  assert.throws(() => parseUpgradeArgs(['--channel', 'nightly']), /Unknown channel: nightly/);
  assert.throws(() => parseUpgradeArgs(['--channel']), /requires a value/);
});

test('parseUpgradeArgs still rejects unknown positional tokens', () => {
  assert.throws(() => parseUpgradeArgs(['nonsense']), /Unknown option: nonsense/);
  assert.throws(() => parseUpgradeArgs(['--check', 'nonsense']), /Unknown option: nonsense/);
});

test('debArch maps process.arch to the deb suffix', () => {
  assert.strictEqual(debArch('x64'), 'amd64');
  assert.strictEqual(debArch('arm64'), 'arm64');
  assert.strictEqual(debArch('ia32'), null);
});

test('pickDebAssetUrl picks the deb for this architecture', () => {
  const assets = [
    { name: 'YetAnotherElectronTerm-8.0.1.AppImage', browser_download_url: 'https://x/app.AppImage' },
    { name: 'yet-another-electron-term_8.0.1_amd64.deb', browser_download_url: 'https://x/amd64.deb' },
    { name: 'yet-another-electron-term_8.0.1_arm64.deb', browser_download_url: 'https://x/arm64.deb' },
  ];
  assert.strictEqual(pickDebAssetUrl(assets, 'x64'), 'https://x/amd64.deb');
  assert.strictEqual(pickDebAssetUrl(assets, 'arm64'), 'https://x/arm64.deb');
  assert.strictEqual(pickDebAssetUrl(assets, 'ia32'), null);
  assert.strictEqual(pickDebAssetUrl([], 'x64'), null);
});

test('resolveRelease extracts the AppImage and arch-matching deb', async () => {
  const rel = await resolveRelease({
    tag_name: 'v8.2.0-beta.1',
    assets: [
      { name: 'YetAnotherElectronTerm-8.2.0-beta.1.AppImage', browser_download_url: 'https://x/app.AppImage' },
      { name: 'yet-another-electron-term_8.2.0-beta.1_amd64.deb', browser_download_url: 'https://x/amd64.deb' },
      { name: 'yet-another-electron-term_8.2.0-beta.1_arm64.deb', browser_download_url: 'https://x/arm64.deb' },
      { name: 'beta-linux.yml', browser_download_url: 'https://x/beta-linux.yml' },
    ],
  }, 'beta');
  assert.strictEqual(rel.tag, 'v8.2.0-beta.1');
  assert.strictEqual(rel.version, '8.2.0-beta.1');
  assert.strictEqual(rel.appimageUrl, 'https://x/app.AppImage');
  const want = debArch();
  assert.strictEqual(rel.debUrl, want ? `https://x/${want}.deb` : null);
});

test('debInstallHint prints download + apt commands, never sudo itself', () => {
  const lines = debInstallHint(
    'https://github.com/invince/YAET-RELEASE/releases/download/v8.0.1/yet-another-electron-term_8.0.1_amd64.deb',
  );
  assert.strictEqual(lines.length, 2);
  assert.match(lines[0], /curl -fL -o \/tmp\/yet-another-electron-term_8\.0\.1_amd64\.deb /);
  assert.match(lines[0], /releases\/download\/v8\.0\.1\//);
  assert.match(lines[1], /sudo apt-get install -y \/tmp\/yet-another-electron-term_8\.0\.1_amd64\.deb/);
});
