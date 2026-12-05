/**
 * Environment-aware config paths and keyring identities.
 * Run: node --test back/src/runtime/services/envConfig.spec.js
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');

const env = require('./envConfig');

const saved = {};
beforeEach(() => {
  saved.NODE_ENV = process.env.NODE_ENV;
  saved.YAET_HOME = process.env.YAET_HOME;
  delete process.env.NODE_ENV;
  delete process.env.YAET_HOME;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe('envConfig', () => {
  it('uses ~/.yaet in production', () => {
    assert.equal(env.isDevelopment(), false);
    assert.equal(env.getConfigDirName(), '.yaet');
    assert.equal(env.getBaseDir(), os.homedir());
    assert.equal(env.getAppConfigPath(), path.join(os.homedir(), '.yaet'));
    assert.deepEqual(env.getKeytarIdentity(), {
      service: env.PROD_KEYTAR_SERVICE,
      account: env.PROD_KEYTAR_ACCOUNT,
    });
  });

  it('isolates development data and credentials', () => {
    process.env.NODE_ENV = 'development';
    assert.equal(env.isDevelopment(), true);
    assert.equal(env.getConfigDirName(), '.yaet-debug');
    assert.equal(env.getAppConfigPath(), path.join(os.homedir(), '.yaet-debug'));
    assert.deepEqual(env.getKeytarIdentity(), {
      service: env.DEBUG_KEYTAR_SERVICE,
      account: env.DEBUG_KEYTAR_ACCOUNT,
    });
  });

  it('honors YAET_HOME as the base directory', () => {
    process.env.YAET_HOME = '/tmp/yaet-home';
    assert.equal(env.getBaseDir(), '/tmp/yaet-home');
    assert.equal(env.getAppConfigPath(), '/tmp/yaet-home/.yaet');

    process.env.NODE_ENV = 'development';
    assert.equal(env.getAppConfigPath(), '/tmp/yaet-home/.yaet-debug');
  });

  it('keeps prod and debug identities distinct', () => {
    assert.notEqual(env.PROD_KEYTAR_SERVICE, env.DEBUG_KEYTAR_SERVICE);
    assert.notEqual(env.PROD_KEYTAR_ACCOUNT, env.DEBUG_KEYTAR_ACCOUNT);
  });
});
