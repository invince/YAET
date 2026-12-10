const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// The reader resolves paths through envConfig, which caches the config dir on
// first use — set YAET_HOME before requiring anything that touches it.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-fe-'));
process.env.YAET_HOME = HOME;

const { readVerifiedFrontend } = require('./pluginFrontend');

function makeManager({ plugins, pins = {}, hash = (code) => `h:${code.length}` }) {
  return {
    getPluginList: () => plugins.map((id) => ({ id })),
    verifyFrontendCode: (id, code) => {
      const expected = pins[id];
      const actual = hash(code);
      if (!expected) return { ok: false, reason: 'no-pin', actual };
      return expected === actual ? { ok: true, actual } : { ok: false, reason: 'mismatch', expected, actual };
    },
    setCodeHash: (id, value) => {
      pins[id] = value;
    },
    constructor: { hashCode: hash },
  };
}

const log = { warn() {}, error() {}, info() {} };

function writePlugin(id, code) {
  const dir = path.join(HOME, '.yaet', 'plugins', id, 'frontend');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.js'), code, 'utf-8');
}

test('serves a pinned bundle', () => {
  writePlugin('pinned', 'console.log(1)');
  const manager = makeManager({ plugins: ['pinned'], pins: { pinned: 'h:14' } });
  const read = readVerifiedFrontend(manager, 'pinned', log);
  assert.equal(read.ok, true);
  assert.equal(read.code, 'console.log(1)');
});

test('refuses a bundle whose hash no longer matches the pin', () => {
  writePlugin('edited', 'console.log(2)');
  const manager = makeManager({ plugins: ['edited'], pins: { edited: 'h:999' } });
  const read = readVerifiedFrontend(manager, 'edited', log);
  assert.deepEqual(read, { ok: false, reason: 'mismatch' });
});

test('pins on first read when the plugin was enabled before pinning existed', () => {
  writePlugin('legacy', 'console.log(3)');
  const pins = {};
  const manager = makeManager({ plugins: ['legacy'], pins });
  const read = readVerifiedFrontend(manager, 'legacy', log);
  assert.equal(read.ok, true);
  assert.equal(pins.legacy, 'h:14', 'first read pins the hash so later edits are caught');
});

test('refuses ids that are not discovered plugins', () => {
  const manager = makeManager({ plugins: [] });
  assert.deepEqual(readVerifiedFrontend(manager, 'nope', log), { ok: false, reason: 'unknown' });
});

test('refuses path-shaped ids before touching the filesystem', () => {
  const manager = makeManager({ plugins: ['../../etc'] });
  assert.deepEqual(readVerifiedFrontend(manager, '../../etc', log), { ok: false, reason: 'bad-id' });
  assert.deepEqual(readVerifiedFrontend(manager, 'a/b', log), { ok: false, reason: 'bad-id' });
});

test('reports a missing frontend file', () => {
  fs.mkdirSync(path.join(HOME, '.yaet', 'plugins', 'empty'), { recursive: true });
  const manager = makeManager({ plugins: ['empty'] });
  assert.deepEqual(readVerifiedFrontend(manager, 'empty', log), { ok: false, reason: 'missing' });
});
