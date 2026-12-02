const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const CryptoJS = require('crypto-js');
const { createHeadlessTunnelService } = require('./headlessTunnelRuntime');

function silentLog() {
  return { info() {}, error() {}, warn() {} };
}

function encrypted(value, key = 'right-key') {
  const raw = typeof value === 'string' ? value : JSON.stringify(value);
  return CryptoJS.AES.encrypt(raw, key).toString();
}

function runtimeClass(state = {}) {
  return class FakeRuntimeAPI {
    constructor(log, options) {
      state.runtimeOptions = options;
      state.runtimeCount = (state.runtimeCount || 0) + 1;
      if (state.failOnRuntimeCount === state.runtimeCount) {
        throw new Error('runtime init failed');
      }
    }

    setSecretRepo(fn) {
      state.secrets = fn();
    }

    setProxyRepo(fn) {
      state.proxies = fn();
    }
  };
}

function tunnelClass(state = {}) {
  return class FakeTunnelService {
    constructor(log, options) {
      state.serviceOptions = options;
    }

    list() {
      return (state.list || []).slice();
    }

    async start(tunnelId) {
      return { tunnelId, status: 'active' };
    }

    async stop() {
      return !!state.stopResult;
    }

    async stopAll() {
      return (state.stopAll || []).slice();
    }
  };
}

function configService(files = {}, loaded = []) {
  return {
    async load(fileName) {
      loaded.push(fileName);
      const value = files[fileName];
      if (value && value.code === 'ENOENT') {
        const err = new Error('missing file');
        err.code = 'ENOENT';
        throw err;
      }
      return value == null ? '' : value;
    },
  };
}

describe('headless tunnel runtime', () => {
  it('initializes lazy runtime repositories from injected config', async () => {
    const state = {
      list: [{ tunnelId: 't1', status: 'active' }],
      stopResult: true,
      stopAll: ['t1'],
    };
    const loaded = [];
    const service = createHeadlessTunnelService({
      log: silentLog(),
      getMasterKey: async () => 'test-master-key',
      configService: configService({
        'secrets.json': JSON.stringify({ secrets: [{ id: 's1' }] }),
        'proxies.json': JSON.stringify({ proxies: [{ id: 'p1' }] }),
      }, loaded),
      decrypt: async (value) => value,
      RuntimeAPI: runtimeClass(state),
      TunnelService: tunnelClass(state),
    });

    assert.equal(state.runtimeCount, undefined);

    assert.deepEqual(await service.list(), [{ tunnelId: 't1', status: 'active' }]);
    assert.equal(state.runtimeCount, 1);
    assert.deepEqual(state.secrets, { secrets: [{ id: 's1' }] });
    assert.deepEqual(state.proxies, { proxies: [{ id: 'p1' }] });
    assert.deepEqual(loaded, ['secrets.json', 'proxies.json']);
    assert.deepEqual(await service.start('t1'), { tunnelId: 't1', status: 'active' });
    assert.equal(await service.stop('t1'), true);
    assert.deepEqual(await service.stopAll(), ['t1']);
  });

  it('uses injected repositories without reading config files', async () => {
    const state = {};
    const loaded = [];
    const service = createHeadlessTunnelService({
      log: silentLog(),
      getMasterKey: async () => 'test-master-key',
      configService: configService({ 'secrets.json': 'must-not-load' }, loaded),
      decrypt: async () => 'must-not-decrypt',
      secrets: { secrets: [{ id: 'injected' }] },
      proxies: { proxies: [{ id: 'injected' }] },
      RuntimeAPI: runtimeClass(state),
      TunnelService: tunnelClass(state),
    });

    await service.list();

    assert.deepEqual(loaded, []);
    assert.deepEqual(state.secrets, { secrets: [{ id: 'injected' }] });
    assert.deepEqual(state.proxies, { proxies: [{ id: 'injected' }] });
  });

  it('falls back to empty repositories when encrypted files are missing', async () => {
    const state = {};
    const service = createHeadlessTunnelService({
      log: silentLog(),
      getMasterKey: async () => 'test-master-key',
      configService: configService({
        'secrets.json': { code: 'ENOENT' },
        'proxies.json': null,
      }),
      decrypt: async () => {
        throw new Error('decrypt should not run');
      },
      RuntimeAPI: runtimeClass(state),
      TunnelService: tunnelClass(state),
    });

    await service.list();

    assert.deepEqual(state.secrets, { secrets: [] });
    assert.deepEqual(state.proxies, { proxies: [] });
  });

  it('rejects malformed decrypted repository JSON', async () => {
    const service = createHeadlessTunnelService({
      log: silentLog(),
      getMasterKey: async () => 'test-master-key',
      configService: configService({ 'secrets.json': 'ciphertext' }),
      decrypt: async () => 'not-json',
      RuntimeAPI: runtimeClass(),
      TunnelService: tunnelClass(),
    });

    await assert.rejects(service.list(), /Failed to parse secrets\.json/);
  });

  it('rejects encrypted repositories that cannot be decrypted with the master key', async () => {
    const service = createHeadlessTunnelService({
      log: silentLog(),
      getMasterKey: async () => 'right-key',
      configService: configService({
        'secrets.json': encrypted({ secrets: [] }, 'wrong-key'),
        'proxies.json': '',
      }),
      RuntimeAPI: runtimeClass(),
      TunnelService: tunnelClass(),
    });

    await assert.rejects(service.list(), /Master key unavailable or config ciphertext invalid/);
  });

  it('resets a failed initialization so later calls can retry', async () => {
    const state = {
      failOnRuntimeCount: 1,
      list: [{ tunnelId: 'retry', status: 'active' }],
    };
    const service = createHeadlessTunnelService({
      log: silentLog(),
      getMasterKey: async () => 'test-master-key',
      configService: configService({}),
      decrypt: async () => 'must-not-decrypt',
      RuntimeAPI: runtimeClass(state),
      TunnelService: tunnelClass(state),
    });

    await assert.rejects(service.list(), /runtime init failed/);
    assert.deepEqual(await service.list(), [{ tunnelId: 'retry', status: 'active' }]);
    assert.equal(state.runtimeCount, 2);
  });
});
