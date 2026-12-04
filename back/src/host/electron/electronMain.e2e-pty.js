const path = require('path');

// ── Mock 1: adapter/ipc/security.js ──
const mock = require('../../adapter/ipc/security.mock');
const cachePath = path.join(__dirname, '..', '..', 'adapter', 'ipc', 'security.js');
require.cache[cachePath] = { exports: mock, loaded: true };

// ── Mock 2: back/src/runtime/services/secretService.js — avoid keytar (native module) ──
const secSvcPath = path.join(__dirname, '..', '..', 'runtime', 'services', 'secretService.js');
require.cache[secSvcPath] = {
  exports: {
    SecurityService: class {
      constructor() { this._store = new Map(); }
      async save(pw) { this._store.set('key', pw); }
      async get() { return this._store.get('key') || null; }
      async delete() { this._store.delete('key'); }
    },
    // NOTE: real AES decrypt (same mockStore key that crypto.encrypt used),
    // so main-process decrypt paths (RuntimeAPI, TunnelService, AI tools)
    // behave like production. A '{}' stub would make them silently see
    // empty profiles even after the UI saved real ones.
    decrypt: (...args) => mock.decrypt(...args),
  },
  loaded: true,
};

// ── Mock 3: back/src/runtime/services/profileService.js — avoid keytar (native module) ──
const profileSvcPath = path.join(__dirname, '..', '..', 'runtime', 'services', 'profileService.js');
require.cache[profileSvcPath] = {
  exports: {
    ProfileService: class {
      constructor() {}
      async findProfileByName(name) { throw new Error(`Profile not found: '${name}'`); }
      async findProfileById(id) { throw new Error(`Profile not found: '${id}'`); }
      async listSSHProfiles() { return []; }
      async resolveSSHConfigByName(name) { throw new Error(`Profile not found: '${name}'`); }
      async resolveSSHConfigById(id) { throw new Error(`Profile not found: '${id}'`); }
      async resolveSCPConfig(name) { throw new Error(`Profile not found: '${name}'`); }
    },
  },
  loaded: true,
};

// NOTE: node-pty and local.js / winRM.js are NOT mocked here.
// This entry point is for e2e tests that need real PTY behavior.

require('./electronMain');
