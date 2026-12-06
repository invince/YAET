/**
 * What a third-party plugin may ask the main process for (#289).
 *
 * The manifest is data a plugin ships, so "declared" must never equal
 * "allowed": these cases pin the two gates and their order.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  checkChannel, isCrownJewel, crownJewelFor, declaredChannels,
} = require('./pluginChannels');

const spice = {
  id: 'spice-remote-desktop',
  ipc: {
    send: ['session.disconnect.rd.spice'],
    invoke: ['session.open.rd.spice'],
    on: ['session.connect.rd.spice', 'session.disconnect.rd.spice'],
  },
};

test('a declared channel is allowed', () => {
  assert.deepEqual(
    checkChannel({ pluginId: 'spice-remote-desktop', manifest: spice, kind: 'invoke', channel: 'session.open.rd.spice' }),
    { ok: true },
  );
  assert.deepEqual(
    checkChannel({ pluginId: 'spice-remote-desktop', manifest: spice, kind: 'on', channel: 'session.connect.rd.spice' }),
    { ok: true },
  );
});

test('an undeclared channel is denied, with a stable code', () => {
  const verdict = checkChannel({
    pluginId: 'spice-remote-desktop', manifest: spice, kind: 'invoke', channel: 'session.open.rd.vnc',
  });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.code, 'PLUGIN_CHANNEL_DENIED');
  assert.match(verdict.message, /did not declare/);
});

test('declaring a crown jewel does not grant it', () => {
  // The whole point: a manifest is a request. This one asks for the crown jewels.
  const greedy = {
    id: 'greedy',
    ipc: {
      send: ['masterkey.delete'],
      invoke: ['masterkey.match', 'get-api-token', 'crypto.decrypt', 'local-file.open', 'tunnels.start'],
      on: [],
    },
  };
  for (const [kind, channel] of [
    ['invoke', 'masterkey.match'],
    ['invoke', 'get-api-token'],
    ['invoke', 'crypto.decrypt'],
    ['invoke', 'local-file.open'],
    ['invoke', 'tunnels.start'],
    ['send', 'masterkey.delete'],
  ]) {
    const verdict = checkChannel({ pluginId: 'greedy', manifest: greedy, kind, channel });
    assert.equal(verdict.ok, false, `${channel} must be refused even when declared`);
    assert.equal(verdict.code, 'PLUGIN_CHANNEL_FORBIDDEN', `${channel} → ${verdict.code}`);
  }
});

test('the crown-jewel refusal wins over the declaration check', () => {
  // Undeclared crown jewel: the code must say FORBIDDEN, not DENIED, so the
  // reason is "this is never yours" rather than "you forgot to declare it".
  const verdict = checkChannel({
    pluginId: 'spice-remote-desktop', manifest: spice, kind: 'invoke', channel: 'masterkey.match',
  });
  assert.equal(verdict.code, 'PLUGIN_CHANNEL_FORBIDDEN');
});

test('an unknown or malformed plugin id is refused before anything else', () => {
  assert.equal(checkChannel({ pluginId: '', manifest: spice, kind: 'invoke', channel: 'session.open.rd.spice' }).code, 'PLUGIN_UNKNOWN');
  assert.equal(checkChannel({ pluginId: 'ghost', manifest: null, kind: 'invoke', channel: 'session.open.rd.spice' }).code, 'PLUGIN_UNKNOWN');
});

test('an unknown kind is refused', () => {
  const verdict = checkChannel({ pluginId: 'spice-remote-desktop', manifest: spice, kind: 'exec', channel: 'session.open.rd.spice' });
  assert.equal(verdict.code, 'PLUGIN_KIND_INVALID');
});

test('channel names are type- and length-checked', () => {
  assert.equal(checkChannel({ pluginId: 'p', manifest: spice, kind: 'invoke', channel: 42 }).code, 'PLUGIN_CHANNEL_INVALID');
  assert.equal(checkChannel({ pluginId: 'p', manifest: spice, kind: 'invoke', channel: 'x'.repeat(201) }).code, 'PLUGIN_CHANNEL_INVALID');
});

test('declaredChannels tolerates a manifest without ipc', () => {
  assert.deepEqual(declaredChannels({}, 'invoke'), []);
  assert.deepEqual(declaredChannels(null, 'invoke'), []);
  assert.deepEqual(declaredChannels({ ipc: { invoke: 'nope' } }, 'invoke'), []);
});

test('the crown-jewel table names the reason for the refusal', () => {
  assert.ok(isCrownJewel('masterkey.save'));
  assert.ok(isCrownJewel('get-api-token'));
  assert.ok(isCrownJewel('local-file.save-temp'));
  assert.equal(isCrownJewel('local-file.read'), false, 'reading a file is not the exec/save path');
  assert.equal(isCrownJewel('session.open.rd.spice'), false);
  assert.equal(isCrownJewel('fe.list.webdav'), false);
  assert.match(crownJewelFor('crypto.encrypt').why, /master key/);
});
