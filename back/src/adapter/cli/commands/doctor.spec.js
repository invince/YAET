/**
 * `yaet doctor` against a real config dir.
 *
 * This exists because a refactor can leave a module referencing a function it
 * never imported: unit tests pass, the suite is green, and the command dies the
 * first time someone runs it. So run the actual CLI in a child process over a
 * temp YAET_HOME and check both the output and the exit code.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const CryptoJS = require('crypto-js');

const CLI = path.join(__dirname, '..', 'index.js');
const KEY = 'doctor-spec-key';

function legacyEnvelope(obj) {
  // v0: no prefix, exactly what an old install has on disk.
  return CryptoJS.AES.encrypt(JSON.stringify(obj), KEY).toString();
}

function runDoctor(home) {
  const env = { ...process.env, YAET_HOME: home, YAET_MASTER_KEY: KEY, YAET_AUDIT_LOG_DISABLE: '1' };
  delete env.YAET_MASTER_KEY_FILE;
  delete env.YAET_AUDIT_LOG_PATH;
  delete env.YAET_AUDIT_LOG_DIR;
  const res = spawnSync(process.execPath, [CLI, 'doctor'], { env, encoding: 'utf8', timeout: 120000 });
  return { status: res.status, out: `${res.stdout || ''}${res.stderr || ''}` };
}

function makeHome(files) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-doctor-'));
  const dir = path.join(home, '.yaet');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ terminal: {} }), 'utf8');
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content, 'utf8');
  }
  return { home, dir };
}

test('doctor decrypts the stores and reports each envelope version', () => {
  const { home, dir } = makeHome({ 'profiles.json': legacyEnvelope({ profiles: [] }) });
  try {
    const { status, out } = runDoctor(home);
    assert.doesNotMatch(out, /is not defined/, `doctor crashed on a missing identifier:\n${out}`);
    assert.match(out, /settings\.json parses/);
    assert.match(out, /profiles\.json decrypts \(envelope v0\)/);
    assert.match(out, /run 'yaet masterkey upgrade'/, 'legacy envelopes should be called out');
    assert.equal(status, 0, `doctor should pass on a readable config:\n${out}`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
  assert.ok(dir);
});

test('doctor reports a tampered v2 store as a failure, not a silent pass', () => {
  const { encryptString } = require('../../../runtime/services/cipherFormat');
  const sealed = encryptString(JSON.stringify({ profiles: [] }), KEY);
  const parts = sealed.split(':');
  const body = Buffer.from(parts[6], 'base64');
  body[body.length - 1] ^= 0xff;
  parts[6] = body.toString('base64');

  const { home } = makeHome({ 'profiles.json': parts.join(':') });
  try {
    const { status, out } = runDoctor(home);
    assert.match(out, /profiles\.json: .*integrity/i);
    assert.equal(status, 1, 'a failing store must make doctor exit non-zero');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
