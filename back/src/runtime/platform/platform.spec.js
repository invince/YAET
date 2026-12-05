/**
 * PlatformServices contract + fake implementation tests.
 * Run: node --test src-runtime/platform/platform.spec.js
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { assertPlatform } = require('./interfaces');
const { createFakePlatform } = require('./fake');

describe('PlatformServices', () => {
  it('accepts a complete fake platform', () => {
    assert.doesNotThrow(() => assertPlatform(createFakePlatform()));
  });

  it('rejects a missing capability', () => {
    const p = createFakePlatform();
    delete p.shell;
    assert.throws(() => assertPlatform(p), /missing "shell"/);
  });

  it('rejects a malformed keyring', () => {
    const p = createFakePlatform();
    p.keyring = { get() {} };
    assert.throws(() => assertPlatform(p), /keyring\.set must be a function/);
  });

  it('fake keyring stores and deletes per service/account', async () => {
    const p = createFakePlatform();
    assert.equal(await p.keyring.get('svc', 'acct'), null);
    await p.keyring.set('svc', 'acct', 'secret');
    assert.equal(await p.keyring.get('svc', 'acct'), 'secret');
    await p.keyring.delete('svc', 'acct');
    assert.equal(await p.keyring.get('svc', 'acct'), null);
  });

  it('fake shell records calls', async () => {
    const p = createFakePlatform();
    assert.equal(await p.shell.openPath('/tmp/x'), '');
    assert.deepEqual(p._shellCalls, [['openPath', '/tmp/x']]);
  });
});
