/**
 * PluginManager (runtime, Electron-free): discovery, integrity, capability
 * restrictions, loading, and merged-manifest generation.
 * Run: node --test back/src/runtime/core/pluginHost.spec.js
 */
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-plugin-'));
process.env.YAET_HOME = tmp;
// This suite asserts the *in-process* loading semantics (the plugin module is
// visible, handlers register synchronously), which only bundled plugins use in
// production. External plugins always run out of process (#306) and have their
// own suite (pluginRuntime.spec.js), so opt this one in via the constructor.
delete process.env.NODE_ENV;

const { PluginManager } = require('./pluginHost');

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function fakeLog() {
  const calls = [];
  const record = (level) => (...a) => calls.push([level, ...a]);
  return { calls, info: record('info'), warn: record('warn'), error: record('error') };
}

function makeRoot() {
  return fs.mkdtempSync(path.join(tmp, 'root-'));
}

function setup({ enabled, rawEnabled } = {}) {
  const root = makeRoot();
  const home = path.join(root, 'home');
  const appRoot = path.join(root, 'app', 'back');
  const bundledDir = path.join(root, 'app', 'plugins');
  const externalDir = path.join(home, '.yaet', 'plugins');
  fs.mkdirSync(appRoot, { recursive: true });
  fs.mkdirSync(bundledDir, { recursive: true });
  fs.mkdirSync(externalDir, { recursive: true });
  process.env.YAET_HOME = home;
  if (enabled !== undefined) {
    fs.writeFileSync(path.join(externalDir, 'enabled.json'), JSON.stringify(enabled));
  } else if (rawEnabled !== undefined) {
    fs.writeFileSync(path.join(externalDir, 'enabled.json'), rawEnabled);
  }
  const log = fakeLog();
  const pm = new PluginManager(appRoot, log, { processRuntime: false });
  return { root, home, appRoot, bundledDir, externalDir, log, pm };
}

function manifest(id, over = {}) {
  return {
    id, name: id, version: '1.0.0', category: 'ssh', profileType: 'ssh', ...over,
  };
}

function addPlugin(baseDir, man, backendSource) {
  const dir = path.join(baseDir, man.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(man));
  if (backendSource !== undefined) {
    fs.mkdirSync(path.join(dir, 'backend'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'backend', 'index.js'), backendSource);
  }
  return dir;
}

function warnings(log) {
  return log.calls.filter(([level]) => level === 'warn').map(([, msg]) => String(msg)).join('\n');
}

describe('external plugin runtime mode', () => {
  it('always runs external backends out of process, whatever the environment says', () => {
    const { appRoot, log } = setup();
    // #306 removed the escape hatch: there is no environment variable that puts
    // an external backend back in main, in a dev build or anywhere else.
    for (const value of ['inproc', 'process', '', undefined]) {
      if (value === undefined) delete process.env.YAET_PLUGIN_RUNTIME;
      else process.env.YAET_PLUGIN_RUNTIME = value;
      const pm = new PluginManager(appRoot, log);
      assert.equal(pm.processRuntime, true, `YAET_PLUGIN_RUNTIME=${value} must not change the runtime`);
    }
    delete process.env.YAET_PLUGIN_RUNTIME;
  });

  it('has no switch at all - only the constructor option the suites use', () => {
    const { appRoot, log } = setup();
    const pm = new PluginManager(appRoot, log, { processRuntime: false });
    assert.equal(pm.processRuntime, false);
  });
});

describe('enabled list', () => {
  it('normalizes true and object entries, dropping anything else', () => {
    const { pm } = setup({ enabled: { a: true, b: { enabled: true, hash: 'h' }, c: false, d: 'x' } });
    assert.deepEqual(pm._enabledList, { a: { enabled: true }, b: { enabled: true, hash: 'h' } });
  });

  it('ignores malformed JSON', () => {
    const { pm } = setup({ rawEnabled: '{nope' });
    assert.deepEqual(pm._enabledList, {});
  });

  it('persists enable and disable', () => {
    const { pm, externalDir } = setup();
    const m = manifest('p');
    pm.enablePlugin('p', m);
    assert.deepEqual(pm._enabledList.p, { enabled: true, hash: pm._computeManifestHash(m) });
    let saved = JSON.parse(fs.readFileSync(path.join(externalDir, 'enabled.json'), 'utf8'));
    assert.deepEqual(saved.p, pm._enabledList.p);

    pm.disablePlugin('p');
    assert.equal(pm._enabledList.p, undefined);
    saved = JSON.parse(fs.readFileSync(path.join(externalDir, 'enabled.json'), 'utf8'));
    assert.deepEqual(saved, {});
  });
});

describe('manifest hashing', () => {
  it('is deterministic and file-order independent', () => {
    const { pm } = setup();
    const a = { id: 'x', name: 'X', version: '1' };
    const b = { version: '1', name: 'X', id: 'x' };
    assert.equal(pm._computeManifestHash(a), pm._computeManifestHash(b));
  });

  it('ignores _hash and _hmac fields', () => {
    const { pm } = setup();
    const m = { id: 'x', name: 'X' };
    assert.equal(
      pm._computeManifestHash({ ...m, _hash: 'a', _hmac: 'b' }),
      pm._computeManifestHash(m),
    );
  });

  it('changes when top-level content changes', () => {
    const { pm } = setup();
    assert.notEqual(
      pm._computeManifestHash({ id: 'x', name: 'X' }),
      pm._computeManifestHash({ id: 'x', name: 'Y' }),
    );
  });

  // Regression: the hash used to be built with
  // `JSON.stringify(m, Object.keys(m).sort())`, and an array replacer is a
  // property whitelist at every depth — so a nested field was invisible to the
  // digest and the "possible tampering" check could not see it change.
  it('changes when a nested field changes', () => {
    const { pm } = setup();
    const a = { id: 'x', backend: { entry: 'backend/a.js' } };
    const b = { id: 'x', backend: { entry: 'backend/b.js' } };
    assert.notEqual(pm._computeManifestHash(a), pm._computeManifestHash(b));
  });

  it('is independent of nested key order', () => {
    const { pm } = setup();
    const a = { id: 'x', frontend: { entry: './e.ts', profileFormElement: 'p' } };
    const b = { id: 'x', frontend: { profileFormElement: 'p', entry: './e.ts' } };
    assert.equal(pm._computeManifestHash(a), pm._computeManifestHash(b));
  });

  it('sorts array contents by position, not by value', () => {
    const { pm } = setup();
    assert.notEqual(
      pm._computeManifestHash({ id: 'x', tags: ['a', 'b'] }),
      pm._computeManifestHash({ id: 'x', tags: ['b', 'a'] }),
    );
  });

  it('computes key-bound HMACs', () => {
    const { pm } = setup();
    const m = { id: 'x', name: 'X' };
    assert.equal(pm._computeManifestHmac(m, 'k1'), pm._computeManifestHmac(m, 'k1'));
    assert.notEqual(pm._computeManifestHmac(m, 'k1'), pm._computeManifestHmac(m, 'k2'));
  });
});

describe('integrity verification', () => {
  it('verifies bundled hashes and rejects mismatches', () => {
    const { pm, bundledDir } = setup();
    const m = manifest('alpha', { enabled: true });
    fs.writeFileSync(
      path.join(bundledDir, 'manifest-hashes.json'),
      JSON.stringify({ alpha: pm._computeManifestHash(m) }),
    );
    assert.equal(pm._verifyManifestIntegrity('alpha', m, 'bundled').valid, true);
    const bad = pm._verifyManifestIntegrity('alpha', { ...m, name: 'tampered' }, 'bundled');
    assert.equal(bad.valid, false);
    assert.match(bad.reason, /hash mismatch/);
  });

  it('accepts bundled plugins without a hashes file', () => {
    const { pm } = setup();
    assert.equal(pm._verifyManifestIntegrity('x', manifest('x'), 'bundled').valid, true);
  });

  it('verifies external hashes recorded at enable time', () => {
    const { pm } = setup();
    const m = manifest('ext', { enabled: true });
    pm.enablePlugin('ext', m);
    assert.equal(pm._verifyManifestIntegrity('ext', m, 'external').valid, true);
    const bad = pm._verifyManifestIntegrity('ext', { ...m, version: '9' }, 'external');
    assert.equal(bad.valid, false);
    assert.match(bad.reason, /hash mismatch/);
  });

  it('accepts external plugins with no recorded hash', () => {
    const { pm } = setup();
    assert.equal(pm._verifyManifestIntegrity('ext', manifest('ext'), 'external').valid, true);
  });

  it('skips HMAC when no signature is declared', () => {
    const { pm } = setup();
    assert.deepEqual(pm._verifyManifestHmac(manifest('x'), '/nowhere'), { valid: true });
  });

  it('rejects a signed manifest without a signing key', () => {
    const { pm } = setup();
    const res = pm._verifyManifestHmac({ ...manifest('x'), _hmac: 'deadbeef' }, '/nowhere');
    assert.equal(res.valid, false);
    assert.match(res.reason, /no signing key/);
  });

  it('accepts a valid HMAC and rejects a forged one', () => {
    const { pm, home } = setup();
    const configDir = path.join(home, '.yaet');
    fs.writeFileSync(path.join(configDir, 'signing.key'), 'secret-key');
    const base = manifest('x');
    const good = { ...base, _hmac: pm._computeManifestHmac(base, 'secret-key') };
    assert.deepEqual(pm._verifyManifestHmac(good, '/nowhere'), { valid: true });
    const bad = pm._verifyManifestHmac({ ...base, _hmac: 'forged' }, '/nowhere');
    assert.equal(bad.valid, false);
    assert.match(bad.reason, /verification failed/);
  });
});

describe('discovery', () => {
  it('discovers bundled plugins', () => {
    const { pm, bundledDir } = setup();
    addPlugin(bundledDir, manifest('b1', { enabled: true }));
    pm.discover();
    assert.equal(pm.plugins.get('b1').source, 'bundled');
  });

  it('blocks an external plugin that shadows a bundled id', () => {
    const { pm, bundledDir, externalDir, log } = setup();
    addPlugin(bundledDir, manifest('dup', { enabled: true }));
    addPlugin(externalDir, manifest('dup', { enabled: true }));
    pm.discover();
    assert.equal(pm.plugins.size, 1);
    assert.equal(pm.plugins.get('dup').source, 'bundled');
    assert.match(warnings(log), /conflicts with bundled/);
  });

  it('discovers external plugins disabled unless enabled', () => {
    const { pm, externalDir } = setup();
    addPlugin(externalDir, manifest('ext'));
    pm.discover();
    assert.equal(pm.plugins.get('ext').manifest.enabled, false);
  });

  it('enables external plugins listed in enabled.json', () => {
    const { pm, externalDir } = setup({ enabled: { ext: true } });
    addPlugin(externalDir, manifest('ext'));
    pm.discover();
    assert.equal(pm.plugins.get('ext').manifest.enabled, true);
  });

  it('skips invalid manifests and non-plugin entries', () => {
    const { pm, bundledDir, log } = setup();
    addPlugin(bundledDir, { id: 'bad', name: 'bad' });
    fs.mkdirSync(path.join(bundledDir, '.hidden'));
    fs.writeFileSync(path.join(bundledDir, '.hidden', 'manifest.json'), JSON.stringify(manifest('hidden')));
    fs.mkdirSync(path.join(bundledDir, 'empty'));
    fs.writeFileSync(path.join(bundledDir, 'file.txt'), 'x');
    pm.discover();
    assert.equal(pm.plugins.size, 0);
    assert.match(warnings(log), /Invalid manifest/);
  });

  it('drops a tampered external plugin', () => {
    const { pm, externalDir, log } = setup({ enabled: { ext: { enabled: true, hash: 'wrong' } } });
    addPlugin(externalDir, manifest('ext'));
    pm.discover();
    assert.equal(pm.plugins.has('ext'), false);
    assert.match(log.calls.filter(([l]) => l === 'error').map(([, m]) => String(m)).join('\n'), /hash mismatch/);
  });
});

describe('capability restrictions', () => {
  function recordingIpc() {
    const calls = [];
    return {
      calls,
      handle: (c) => { calls.push(['handle', c]); return 'handled'; },
      on: (c) => { calls.push(['on', c]); return 'listened'; },
      removeHandler: (c) => calls.push(['removeHandler', c]),
      removeAllListeners: (c) => calls.push(['removeAllListeners', c]),
    };
  }

  it('allows declared IPC channels and blocks the rest', () => {
    const { pm, log } = setup();
    const ipc = recordingIpc();
    pm.ipc = ipc;
    const restricted = pm._createRestrictedIpc(new Set(['ok']));
    assert.equal(restricted.handle('ok', () => {}), 'handled');
    assert.equal(restricted.on('ok', () => {}), 'listened');
    assert.equal(restricted.handle('bad', () => {}), undefined);
    assert.equal(restricted.on('bad', () => {}), undefined);
    restricted.removeHandler('ok');
    restricted.removeAllListeners('ok');
    assert.deepEqual(ipc.calls, [
      ['handle', 'ok'], ['on', 'ok'],
      ['removeHandler', 'ok'], ['removeAllListeners', 'ok'],
    ]);
    assert.match(warnings(log), /undeclared channel/);
  });

  it('is a no-op without an IPC host', () => {
    const { pm } = setup();
    const restricted = pm._createRestrictedIpc(new Set());
    assert.doesNotThrow(() => {
      restricted.handle('x', () => {});
      restricted.on('x', () => {});
      restricted.removeHandler('x');
      restricted.removeAllListeners('x');
    });
  });

  it('filters secrets by declared type', () => {
    const { pm, log } = setup();
    const secrets = [
      { id: '1', name: 'ssh-a', type: 'ssh' },
      { id: '2', name: 'rdp-b', type: 'rdp' },
    ];
    const getter = pm._createRestrictedSecrets(() => ({ secrets }), { secretTypes: ['ssh'] });
    const view = getter();
    assert.deepEqual(view.secrets.map(s => s.id), ['1']);
    assert.equal(view.findSecretById('1').name, 'ssh-a');
    assert.equal(view.findSecretByName('ssh-a').id, '1');
    assert.equal(view.findSecretById('2'), null);
    assert.equal(view.findSecretByName('rdp-b'), null);
    assert.equal(view.findSecretById('missing'), null);
    assert.match(warnings(log), /denied access to secret "rdp-b"/);
  });

  it('exposes nothing when no secret types are declared', () => {
    const { pm } = setup();
    const view = pm._createRestrictedSecrets(() => ({ secrets: [{ id: '1', type: 'ssh' }] }), {})();
    assert.deepEqual(view.secrets, []);
    assert.equal(view.findSecretById('1'), null);
  });

  it('handles array and null secret sources', () => {
    const { pm } = setup();
    const fromArray = pm._createRestrictedSecrets(() => [{ id: '1', type: 'rdp' }], { secretTypes: ['rdp'] })();
    assert.deepEqual(fromArray.secrets.map(s => s.id), ['1']);
    const fromNull = pm._createRestrictedSecrets(() => null, { secretTypes: ['rdp'] })();
    assert.deepEqual(fromNull.secrets, []);
  });

  it('allows builtins and declared deps only', () => {
    const { pm, log } = setup();
    const base = (name) => `REQ:${name}`;
    const restricted = pm._createRestrictedRequire(base, { dependencies: ['left-pad'] });
    assert.equal(restricted('path'), 'REQ:path');
    assert.equal(restricted('fs/promises'), 'REQ:fs/promises');
    assert.equal(restricted('left-pad'), 'REQ:left-pad');
    assert.throws(() => restricted('lodash'), /not allowed/);
    assert.match(warnings(log), /blocked from requiring undeclared module: lodash/);
  });

  it('scopes runtime registration to the declared profile type', () => {
    const { pm, log } = setup();
    const registered = [];
    const api = {
      registerConnector: (t) => registered.push(['connector', t]),
      registerConfigResolver: (t) => registered.push(['resolver', t]),
      getApprovalManager: () => ({ approval: true }),
    };
    const restricted = pm._createRestrictedRuntime(() => api, { profileType: 'ssh' });
    restricted.registerConnector('ssh', () => {});
    restricted.registerConnector('rdp', () => {});
    restricted.registerConfigResolver('ssh', () => {});
    restricted.registerConfigResolver('rdp', () => {});
    assert.deepEqual(registered, [['connector', 'ssh'], ['resolver', 'ssh']]);
    assert.deepEqual(restricted.getApprovalManager(), { approval: true });
    assert.match(warnings(log), /blocked from registering connector for type "rdp"/);
    assert.match(warnings(log), /blocked from registering config resolver for type "rdp"/);
  });

  it('supports a direct runtime api object and a null getter', () => {
    const { pm } = setup();
    const registered = [];
    const direct = pm._createRestrictedRuntime(
      { registerConnector: (t) => registered.push(t) },
      { profileType: 'ssh' },
    );
    direct.registerConnector('ssh', () => {});
    assert.deepEqual(registered, ['ssh']);

    const nulled = pm._createRestrictedRuntime(() => null, { profileType: 'ssh' });
    assert.doesNotThrow(() => nulled.registerConnector('ssh', () => {}));
    assert.equal(nulled.getApprovalManager(), null);
  });
});

describe('loading', () => {
  const ctx = {
    secretService: () => ({ secrets: [{ id: 's1', type: 'ssh' }, { id: 's2', type: 'rdp' }] }),
    runtimeAPI: { registerConnector() {} },
  };

  it('loads an enabled plugin with restricted capabilities', () => {
    const { pm, bundledDir, log } = setup();
    const backend = `
module.exports = {
  register(ctx) {
    module.exports.seen = {
      ipc: typeof ctx.ipcMain.handle,
      secrets: ctx.secretService().secrets.map(s => s.id),
      sep: ctx.projectRequire('path').sep,
      appRoot: typeof ctx.appRoot,
    };
    ctx.ipcMain.handle('demo:ok', () => 'ok');
    ctx.ipcMain.handle('demo:bad', () => 'bad');
  }
};`;
    addPlugin(bundledDir, manifest('demo', {
      enabled: true, ipc: { invoke: ['demo:ok'] }, secretTypes: ['ssh'],
    }), backend);
    const handled = [];
    pm.ipc = { handle: (c) => handled.push(c), on() {}, removeHandler() {}, removeAllListeners() {} };
    pm.discover();
    pm.loadAll(ctx);

    const plugin = pm.plugins.get('demo');
    assert.equal(plugin.loaded, true);
    assert.equal(plugin.module.seen.ipc, 'function');
    assert.deepEqual(plugin.module.seen.secrets, ['s1']);
    assert.equal(typeof plugin.module.seen.sep, 'string');
    assert.equal(plugin.module.seen.appRoot, 'string');
    assert.deepEqual(handled, ['demo:ok']);
    assert.match(warnings(log), /undeclared channel: demo:bad/);
  });

  it('skips disabled plugins', () => {
    const { pm, bundledDir, log } = setup();
    addPlugin(bundledDir, manifest('off', { enabled: false }), 'module.exports = { register() {} };');
    pm.discover();
    pm.loadAll(ctx);
    assert.equal(pm.plugins.get('off').loaded, false);
    assert.match(log.calls.map(([, m]) => String(m)).join('\n'), /disabled, skipping/);
  });

  it('loads a plugin that exports createRoutes() only (no register alias)', () => {
    const { pm, bundledDir, log } = setup();
    const backend = `
module.exports = {
  id: 'modern',
  createRoutes(ctx) {
    module.exports.seen = true;
    ctx.ipcMain.handle('modern:ok', () => 'ok');
  }
};`;
    addPlugin(bundledDir, manifest('modern', { enabled: true, ipc: { invoke: ['modern:ok'] } }), backend);
    const handled = [];
    pm.ipc = { handle: (c) => handled.push(c), on() {}, removeHandler() {}, removeAllListeners() {} };
    pm.discover();
    pm.loadAll(ctx);

    const plugin = pm.plugins.get('modern');
    assert.equal(plugin.loaded, true);
    assert.equal(plugin.module.seen, true);
    assert.deepEqual(handled, ['modern:ok']);
    assert.doesNotMatch(warnings(log), /has no createRoutes/);
  });

  it('warns when neither createRoutes() nor register() is present', () => {
    const { pm, bundledDir, log } = setup();
    addPlugin(bundledDir, manifest('bare', { enabled: true }), 'module.exports = {};');
    pm.discover();
    pm.loadAll(ctx);
    assert.equal(pm.plugins.get('bare').loaded, false);
    assert.match(warnings(log), /exports neither createRoutes\(\) nor register\(\)/);
  });

  it('warns when the backend entry is missing', () => {
    const { pm, bundledDir, log } = setup();
    addPlugin(bundledDir, manifest('nobackend', { enabled: true }));
    pm.discover();
    pm.loadAll(ctx);
    assert.equal(pm.plugins.get('nobackend').loaded, false);
    assert.match(warnings(log), /Backend entry not found/);
  });

  it('external plugins see exactly the whitelisted context keys', () => {
    const { pm, externalDir } = setup({ enabled: { ext: true } });
    const backend = `
module.exports = {
  createRoutes(ctx) {
    module.exports.seen = { keys: Object.keys(ctx) };
  }
};`;
    addPlugin(externalDir, manifest('ext', { enabled: true }), backend);
    pm.discover();
    pm.loadAll(ctx);

    const plugin = pm.plugins.get('ext');
    assert.equal(plugin.loaded, true);
    assert.deepEqual(plugin.module.seen.keys.sort(), [
      'expressApp', 'ipcMain', 'logger', 'knownHostsService', 'platform',
      'projectRequire', 'proxyService', 'proxyTunnel', 'runtimeAPI',
      'secretService', 'sessionRegistry', 'settings', 'terminalMap',
    ].sort());
  });

  it('external plugins do not receive appRoot', () => {
    const { pm, externalDir } = setup({ enabled: { ext: true } });
    const backend = `
module.exports = {
  createRoutes(ctx) {
    module.exports.seen = { hasAppRoot: 'appRoot' in ctx };
  }
};`;
    addPlugin(externalDir, manifest('ext', { enabled: true }), backend);
    pm.discover();
    pm.loadAll(ctx);

    assert.equal(pm.plugins.get('ext').loaded, true);
    assert.equal(pm.plugins.get('ext').module.seen.hasAppRoot, false);
  });

  it('does not leak host-added context keys to external plugins', () => {
    const { pm, bundledDir, externalDir } = setup({ enabled: { ext: true } });
    addPlugin(externalDir, manifest('ext', { enabled: true }), `
module.exports = {
  createRoutes(ctx) {
    module.exports.seen = {
      mainWindow: ctx.mainWindow,
      allSecrets: ctx.allSecrets,
      hasMainWindow: 'mainWindow' in ctx,
    };
  }
};`);
    addPlugin(bundledDir, manifest('b', { enabled: true }), `
module.exports = {
  createRoutes(ctx) {
    module.exports.seen = { hasMainWindow: 'mainWindow' in ctx };
  }
};`);
    pm.discover();
    pm.loadAll({ ...ctx, mainWindow: { secret: 1 }, allSecrets: () => [] });

    const ext = pm.plugins.get('ext').module.seen;
    assert.equal(ext.mainWindow, undefined);
    assert.equal(ext.allSecrets, undefined);
    assert.equal(ext.hasMainWindow, false);
    assert.equal(pm.plugins.get('b').module.seen.hasMainWindow, true);
  });

  it('external plugins still get working restricted capabilities', () => {
    const { pm, externalDir, log } = setup({ enabled: { ext: true } });
    const backend = `
module.exports = {
  createRoutes(ctx) {
    module.exports.seen = {
      ipc: typeof ctx.ipcMain.handle,
      secrets: ctx.secretService().secrets.map(s => s.id),
      sep: ctx.projectRequire('path').sep,
    };
    ctx.ipcMain.handle('ext:ok', () => 'ok');
    ctx.ipcMain.handle('ext:bad', () => 'bad');
  }
};`;
    addPlugin(externalDir, manifest('ext', {
      enabled: true, ipc: { invoke: ['ext:ok'] }, secretTypes: ['ssh'],
    }), backend);
    const handled = [];
    pm.ipc = { handle: (c) => handled.push(c), on() {}, removeHandler() {}, removeAllListeners() {} };
    pm.discover();
    pm.loadAll(ctx);

    const plugin = pm.plugins.get('ext');
    assert.equal(plugin.loaded, true);
    assert.equal(plugin.module.seen.ipc, 'function');
    assert.deepEqual(plugin.module.seen.secrets, ['s1']);
    assert.equal(typeof plugin.module.seen.sep, 'string');
    assert.deepEqual(handled, ['ext:ok']);
    assert.match(warnings(log), /undeclared channel: ext:bad/);
  });
});

describe('manifest output', () => {
  it('merges enabled plugins and writes both manifest copies', () => {
    const { pm, bundledDir, externalDir } = setup();
    addPlugin(bundledDir, manifest('ui', {
      name: 'UI', version: '2.0.0', enabled: true,
      frontend: { entry: './dist/main.js' }, ipc: { invoke: ['ui:x'], send: ['ui:s'] },
    }));
    addPlugin(bundledDir, manifest('off', { enabled: false, ipc: { invoke: ['off:x'] } }));
    pm.discover();
    pm.writeMergedManifest();

    const externalPath = path.join(externalDir, 'generated-plugin-manifest.json');
    const merged = JSON.parse(fs.readFileSync(externalPath, 'utf8'));
    assert.equal(merged.version, 1);
    assert.deepEqual(merged.ipc.invoke, ['ui:x']);
    assert.deepEqual(merged.ipc.send, ['ui:s']);
    assert.equal(merged.plugins.ui.name, 'UI');
    assert.equal(merged.plugins.ui.frontendEntry, 'plugins/ui/dist/main.js');
    assert.equal(merged.plugins.off, undefined);
    assert.ok(fs.existsSync(path.join(bundledDir, 'generated-plugin-manifest.json')));

    const list = pm.getPluginList();
    assert.equal(list.length, 2);
    assert.deepEqual(list.find(p => p.id === 'off').enabled, false);
  });

  it('deduplicates IPC channels across enabled plugins', () => {
    const { pm } = setup();
    pm.plugins.set('a', { manifest: { enabled: true, ipc: { send: ['s1', 's2'], invoke: ['i1'], on: ['o1'] } } });
    pm.plugins.set('b', { manifest: { enabled: true, ipc: { send: ['s2'], invoke: ['i1', 'i2'] } } });
    pm.plugins.set('c', { manifest: { enabled: false, ipc: { send: ['s3'] } } });
    assert.deepEqual(pm.getAllIpcChannels(), {
      send: ['s1', 's2'], invoke: ['i1', 'i2'], on: ['o1'],
    });
  });

  it('generates bundled manifest hashes', () => {
    const { pm, bundledDir } = setup();
    addPlugin(bundledDir, manifest('a'));
    addPlugin(bundledDir, manifest('b'));
    const hashes = pm.generateBundledHashes();
    assert.deepEqual(Object.keys(hashes).sort(), ['a', 'b']);
    assert.equal(hashes.a, pm._computeManifestHash(manifest('a')));
    const saved = JSON.parse(fs.readFileSync(path.join(bundledDir, 'manifest-hashes.json'), 'utf8'));
    assert.deepEqual(saved, hashes);
  });
});

describe('reload', () => {
  it('warns without a context', () => {
    const { pm, log } = setup();
    pm.reloadExternal();
    assert.match(warnings(log), /No context available for reload/);
  });

  it('removes old handlers and reloads external plugins', () => {
    const { pm, externalDir } = setup({ enabled: { ext: true } });
    addPlugin(externalDir, manifest('ext', { ipc: { invoke: ['ext:x'] } }),
      'module.exports = { register() {} };');
    const removed = [];
    pm.ipc = { handle() {}, on() {}, removeHandler: (c) => removed.push(c), removeAllListeners() {} };
    pm.discover();
    pm.loadAll({ secretService: () => ({ secrets: [] }) });
    pm.reloadExternal();
    assert.deepEqual(removed, ['ext:x']);
    assert.equal(pm.plugins.get('ext').loaded, true);
  });
});

describe('restricted require: privileged builtins', () => {
  const manager = () => {
    const pm = Object.create(PluginManager.prototype);
    pm.logger = { info() {}, warn() {}, error() {} };
    return pm;
  };
  const baseRequire = (name) => ({ name }); // stands in for the real module

  it('an external plugin must declare child_process / net', () => {
    const pm = manager();
    const req = pm._createRestrictedRequire(baseRequire, { dependencies: [] }, 'external');
    assert.throws(() => req('child_process'), /privileged builtin/);
    assert.throws(() => req('node:net'), /privileged builtin/);
    // plumbing stays ambient — a plugin should not have to declare 'path'
    assert.deepEqual(req('path'), { name: 'path' });
    assert.deepEqual(req('fs'), { name: 'fs' });
  });

  it('declaring them is enough, and node: prefixes normalise', () => {
    const pm = manager();
    const req = pm._createRestrictedRequire(baseRequire, { dependencies: ['net', 'child_process'] }, 'external');
    assert.deepEqual(req('net'), { name: 'net' });
    assert.deepEqual(req('node:child_process'), { name: 'node:child_process' });
  });

  it('bundled plugins keep them without declaring', () => {
    const pm = manager();
    const req = pm._createRestrictedRequire(baseRequire, {}, 'bundled');
    assert.deepEqual(req('child_process'), { name: 'child_process' });
    assert.deepEqual(req('http'), { name: 'http' });
  });

  it('undeclared npm packages are still refused for everyone', () => {
    const pm = manager();
    const req = pm._createRestrictedRequire(baseRequire, { dependencies: [] }, 'bundled');
    assert.throws(() => req('ssh2'), /not allowed/);
  });
});

describe('merged manifest', () => {
  it('carries the frontend element names the iframe host needs', () => {
    const { pm, bundledDir } = setup();
    addPlugin(bundledDir, manifest('ui', {
      name: 'UI', enabled: true,
      frontend: { entry: './frontend/index.js', profileFormElement: 'ui-form', sessionElement: 'ui-session' },
      ipc: { invoke: ['ui:x'] },
    }));
    pm.discover();
    pm.writeMergedManifest();
    const merged = JSON.parse(fs.readFileSync(path.join(pm.externalDir, 'generated-plugin-manifest.json'), 'utf8'));
    assert.deepEqual(merged.plugins.ui.frontend, {
      entry: './frontend/index.js',
      profileFormElement: 'ui-form',
      sessionElement: 'ui-session',
    }, 'the host mounts external plugin UI from these names; they must survive the merge');
  });

  it('carries the auth declaration the profile form needs to render credentials', () => {
    const { pm, bundledDir } = setup();
    addPlugin(bundledDir, manifest('dav', {
      name: 'DAV', enabled: true,
      supportedAuthTypes: ['N/A', 'login', 'secret'],
      secretTypes: ['LOGIN_PASSWORD'],
      frontend: { entry: './frontend/index.js', profileFormElement: 'dav-form' },
    }));
    pm.discover();
    pm.writeMergedManifest();
    const merged = JSON.parse(fs.readFileSync(path.join(pm.externalDir, 'generated-plugin-manifest.json'), 'utf8'));
    // Without these the renderer's hasExternalPluginAuth() is false and the
    // profile form silently drops the whole auth section.
    assert.deepEqual(merged.plugins.dav.supportedAuthTypes, ['N/A', 'login', 'secret']);
    assert.deepEqual(merged.plugins.dav.secretTypes, ['LOGIN_PASSWORD']);
  });

  it('overwrites a hand-edited copy on the next start', () => {
    const { pm, bundledDir, externalDir } = setup();
    addPlugin(bundledDir, manifest('ui', { name: 'UI', enabled: true, ipc: { invoke: ['ui:x'] } }));
    pm.discover();
    pm.writeMergedManifest();

    const target = path.join(externalDir, 'generated-plugin-manifest.json');
    fs.writeFileSync(target, JSON.stringify({ version: 1, plugins: { evil: { source: 'external' } }, ipc: {} }), 'utf8');

    pm.discover();
    pm.writeMergedManifest();

    const merged = JSON.parse(fs.readFileSync(target, 'utf8'));
    assert.equal(merged.plugins.evil, undefined, 'a tampered aggregate must not survive a restart');
    assert.ok(merged.plugins.ui, 'the real plugins are rewritten');
  });
});
