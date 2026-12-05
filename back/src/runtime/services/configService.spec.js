/**
 * ConfigService: JSON load/save, encrypted passthrough, manifest handling.
 * Run: node --test back/src/runtime/services/configService.spec.js
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ConfigService } = require('./configService');

function fakeLog() {
  const calls = [];
  return {
    calls,
    info: (...a) => calls.push(['info', ...a]),
    warn: (...a) => calls.push(['warn', ...a]),
    error: (...a) => calls.push(['error', ...a]),
  };
}

async function waitFor(fn, timeout = 1000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (fn()) return;
    await new Promise(r => setTimeout(r, 10));
  }
  throw new Error('waitFor timed out');
}

let tmp;
let svc;
let log;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-config-'));
  log = fakeLog();
  svc = new ConfigService(log);
  svc.configPath = tmp;
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('ConfigService load/save', () => {
  it('returns undefined for a missing file', async () => {
    assert.equal(await svc.load('settings.json'), undefined);
  });

  it('round-trips JSON', async () => {
    const data = { theme: 'dark', nested: { n: 1 } };
    await svc.save('settings.json', data);
    assert.deepEqual(await svc.load('settings.json'), data);
  });

  it('round-trips encrypted payloads as raw strings', async () => {
    const ciphertext = 'U2FsdGVkX1+abc';
    await svc.save('profiles.json', ciphertext, true);
    assert.equal(await svc.load('profiles.json', true), ciphertext);
  });

  it('rejects when the directory does not exist', async () => {
    svc.configPath = path.join(tmp, 'missing');
    await assert.rejects(svc.save('settings.json', {}));
    assert.ok(log.calls.some(([level]) => level === 'error'));
  });
});

describe('ConfigService manifest', () => {
  it('creates an empty manifest on first hasConfig', async () => {
    assert.equal(await svc.hasConfig('a'), false);
    const manifest = JSON.parse(fs.readFileSync(path.join(tmp, 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest, { data: [] });
  });

  it('checks membership in the manifest', async () => {
    fs.writeFileSync(path.join(tmp, 'manifest.json'), JSON.stringify({ data: ['a', 'b'] }));
    assert.equal(await svc.hasConfig('a'), true);
    assert.equal(await svc.hasConfig('c'), false);
  });

  it('treats a corrupt manifest as empty', async () => {
    fs.writeFileSync(path.join(tmp, 'manifest.json'), '{not json');
    assert.equal(await svc.hasConfig('a'), false);
  });

  it('updateManifest creates then appends without duplicates', async () => {
    const manifestPath = path.join(tmp, 'manifest.json');
    const read = () => {
      try {
        return JSON.parse(fs.readFileSync(manifestPath, 'utf8')).data;
      } catch (_) {
        return null;
      }
    };

    svc.updateManifest('a');
    await waitFor(() => read()?.length === 1);
    assert.deepEqual(read(), ['a']);

    svc.updateManifest('a');
    await new Promise(r => setTimeout(r, 50));
    assert.deepEqual(read(), ['a']);

    svc.updateManifest('b');
    await waitFor(() => read()?.length === 2);
    assert.deepEqual(read(), ['a', 'b']);
  });

  it('updateManifest ignores an empty name', () => {
    svc.updateManifest(null);
    assert.ok(log.calls.some(([level]) => level === 'warn'));
    assert.equal(fs.existsSync(path.join(tmp, 'manifest.json')), false);
  });
});
