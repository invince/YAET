const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const JSZip = require('jszip');
const { collectFiles, buildArchive, restoreArchive } = require('./backupArchive');

let tmp;
let source;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-backup-'));
  source = path.join(tmp, 'source');
  fs.mkdirSync(source, { recursive: true });
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

function write(dir, name, content) {
  fs.writeFileSync(path.join(dir, name), content);
}

test('collectFiles maps item names to existing files only', () => {
  write(source, 'profiles.json', 'P');
  write(source, 'secrets.json', 'S');
  const entries = collectFiles(source, ['Profile', 'SECRET', 'Setting', 'Tunnel']);
  assert.deepEqual(entries.map((e) => e.name).sort(), ['profiles.json', 'secrets.json']);
  assert.deepEqual(collectFiles(source, ['policy']), []); // policy is never backed up
});

test('export -> restore into a clean home reproduces the files byte-for-byte', async () => {
  write(source, 'profiles.json', 'v2:encrypted-profiles');
  write(source, 'secrets.json', 'v2:encrypted-secrets');
  const archive = await buildArchive(collectFiles(source, ['Profile', 'Secret']));

  const clean = path.join(tmp, 'clean');
  const result = await restoreArchive(archive, clean);
  assert.deepEqual(result.restored.sort(), ['profiles.json', 'secrets.json']);
  assert.equal(fs.readFileSync(path.join(clean, 'profiles.json'), 'utf8'), 'v2:encrypted-profiles');
  assert.equal(fs.readFileSync(path.join(clean, 'secrets.json'), 'utf8'), 'v2:encrypted-secrets');
  assert.equal(result.backupDir, null); // nothing existed before
});

test('restore backs up files it overwrites', async () => {
  write(source, 'profiles.json', 'new');
  const archive = await buildArchive(collectFiles(source, ['Profile']));

  const target = path.join(tmp, 'target');
  fs.mkdirSync(target, { recursive: true });
  write(target, 'profiles.json', 'old');
  const result = await restoreArchive(archive, target, { now: new Date(2026, 11, 16, 10, 0, 0) });
  assert.equal(fs.readFileSync(path.join(target, 'profiles.json'), 'utf8'), 'new');
  assert.ok(result.backupDir);
  assert.equal(fs.readFileSync(path.join(result.backupDir, 'profiles.json'), 'utf8'), 'old');
});

test('restore skips path traversal, unknown names and oversized entries', async () => {
  const zip = new JSZip();
  zip.file('../evil.json', 'x');
  zip.file('sub/settings.json', 'x');
  zip.file('random.txt', 'x');
  zip.file('policy.json', 'x'); // known file name, but not a backed-up store
  zip.file('settings.json', 'ok');
  const archive = await zip.generateAsync({ type: 'nodebuffer' });

  const target = path.join(tmp, 'target2');
  const result = await restoreArchive(archive, target);
  assert.deepEqual(result.restored, ['settings.json']);
  assert.equal(result.skipped.length, 4);
  assert.equal(fs.existsSync(path.join(tmp, 'evil.json')), false);
  assert.deepEqual(fs.readdirSync(target), ['settings.json']);
});
