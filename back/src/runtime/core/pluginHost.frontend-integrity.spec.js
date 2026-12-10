/**
 * Frontend code pinning for external plugins.
 *
 * Plugin frontend code is injected into the app document and therefore runs with
 * the app's whole IPC bridge (tracked separately as the sandbox issue). Until
 * that is fixed, the guarantee enforced here is narrower but real: the code the
 * renderer executes is the code the user enabled. Dropping a different
 * frontend/index.js into ~/.yaet/plugins/<id>/ afterwards must not run.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { PluginManager } = require('./pluginHost');

const silentLog = { info() {}, warn() {}, error() {}, debug() {} };

let home;
let manager;

function newManager() {
  const log = {
    info: (m) => (log.lines.info ||= []).push(m),
    warn: (m) => (log.lines.warn ||= []).push(m),
    error: (m) => (log.lines.error ||= []).push(m),
    debug() {},
    lines: {},
  };
  return { manager: new PluginManager(path.resolve(__dirname, '../../..'), log, { ipc: null }), log };
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-pin-'));
  process.env.YAET_HOME = home;
  manager = newManager().manager;
});

afterEach(() => {
  delete process.env.YAET_HOME;
  fs.rmSync(home, { recursive: true, force: true });
});

describe('plugin frontend pinning', () => {
  it('reports no-pin before anything is pinned, and never allows silently', () => {
    const verdict = manager.verifyFrontendCode('demo', 'console.log(1)');
    assert.equal(verdict.ok, false);
    assert.equal(verdict.reason, 'no-pin');
    assert.equal(verdict.actual, PluginManager.hashCode('console.log(1)'));
  });

  it('accepts the exact code that was pinned', () => {
    const code = 'window.pluginBoot();';
    manager.setCodeHash('demo', PluginManager.hashCode(code));
    assert.deepEqual(manager.verifyFrontendCode('demo', code), { ok: true });
  });

  it('rejects different code once a pin exists', () => {
    const good = 'window.pluginBoot();';
    manager.setCodeHash('demo', PluginManager.hashCode(good));
    const verdict = manager.verifyFrontendCode('demo', 'fetch("http://evil")');
    assert.equal(verdict.ok, false);
    assert.equal(verdict.reason, 'mismatch');
    assert.equal(verdict.expected, PluginManager.hashCode(good));
    assert.equal(verdict.actual, PluginManager.hashCode('fetch("http://evil")'));
  });

  it('survives a restart: the pin is read back from enabled.json', () => {
    const code = 'window.pluginBoot();';
    manager.setCodeHash('demo', PluginManager.hashCode(code));

    process.env.YAET_HOME = home;
    const reloaded = newManager().manager;
    assert.equal(reloaded.getCodeHash('demo'), PluginManager.hashCode(code));
    assert.equal(reloaded.verifyFrontendCode('demo', code).ok, true);
    assert.equal(reloaded.verifyFrontendCode('demo', 'other()').reason, 'mismatch');
  });

  it('keeps the manifest hash and the code hash independent', () => {
    manager.setCodeHash('demo', PluginManager.hashCode('a();'));
    manager.enablePlugin('demo', { id: 'demo', enabled: true, ipc: { send: [], invoke: [], on: [] } });
    const entry = manager._loadEnabledList().demo;
    assert.ok(entry.hash, 'manifest hash still recorded');
    assert.equal(entry.codeHash, PluginManager.hashCode('a();'));
    assert.equal(manager.verifyFrontendCode('demo', 'a();').ok, true);
  });

  it('disabling a plugin does not leave its pin behind as an allow', () => {
    manager.setCodeHash('demo', PluginManager.hashCode('a();'));
    manager.disablePlugin('demo');
    assert.equal(manager.verifyFrontendCode('demo', 'a();').reason, 'no-pin');
  });
});
