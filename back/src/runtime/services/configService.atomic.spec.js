const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ConfigService } = require('./configService');

const silentLog = { info() {}, warn() {}, error() {} };

function tmpService() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-config-'));
  const svc = new ConfigService(silentLog);
  svc.configPath = dir;
  return { svc, dir };
}

test('config: save is atomic and keeps the previous content as .bak', async () => {
  const { svc, dir } = tmpService();
  try {
    await svc.save('settings.json', { v: 1 });
    await svc.save('settings.json', { v: 2 });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')), { v: 2 });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'settings.json.bak'), 'utf8')), { v: 1 });
    assert.equal(fs.existsSync(path.join(dir, 'settings.json.tmp')), false, 'no temp file left behind');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('config: a corrupt file is recovered from .bak', async () => {
  const { svc, dir } = tmpService();
  try {
    await svc.save('settings.json', { good: true });
    await svc.save('settings.json', { good: false });
    fs.writeFileSync(path.join(dir, 'settings.json'), '{"broken":');
    const loaded = await svc.load('settings.json');
    assert.deepEqual(loaded, { good: true }, 'falls back to the last readable copy');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('config: a stale .tmp from an interrupted save is dropped', async () => {
  const { svc, dir } = tmpService();
  try {
    await svc.save('settings.json', { v: 1 });
    fs.writeFileSync(path.join(dir, 'settings.json.tmp'), 'half-written');
    const loaded = await svc.load('settings.json');
    assert.deepEqual(loaded, { v: 1 });
    assert.equal(fs.existsSync(path.join(dir, 'settings.json.tmp')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('config: encrypted payloads are written verbatim and recovered verbatim', async () => {
  const { svc, dir } = tmpService();
  const blob = 'U2FsdGVkX1+opaque';
  try {
    await svc.save('profiles.json', blob, true);
    await svc.save('profiles.json', 'U2FsdGVkX1+newer', true);
    fs.writeFileSync(path.join(dir, 'profiles.json'), 'not-json-at-all');
    // encrypted mode never parses, so a corrupt main file is still "readable"
    assert.equal(await svc.load('profiles.json', true), 'not-json-at-all');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('config: missing file and missing backup resolve to undefined', async () => {
  const { svc, dir } = tmpService();
  try {
    assert.equal(await svc.load('settings.json'), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
