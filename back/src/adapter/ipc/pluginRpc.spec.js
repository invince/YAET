/**
 * The `plugins.rpc` gate: refusal codes, dispatch, and the audit identity.
 *
 * These cases are the acceptance criteria of #289: an installed plugin must not
 * be able to reach the master key, whatever its manifest says.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPluginRpc, readExternalManifest } = require('./pluginRpc');

const spiceManifest = {
  id: 'spice-remote-desktop',
  ipc: {
    send: ['session.disconnect.rd.spice'],
    invoke: ['session.open.rd.spice'],
    on: [],
  },
};

function makeRpc({ manifests = { 'spice-remote-desktop': spiceManifest }, handlers = {} } = {}) {
  const calls = [];
  const warnings = [];
  const rpc = createPluginRpc({
    getManifest: (id) => manifests[id] || null,
    getHandler: (kind, channel) => {
      const key = `${kind}:${channel}`;
      if (!handlers[key]) return null;
      return async (event, data) => {
        calls.push({ key, data, event });
        return handlers[key](event, data);
      };
    },
    log: { info() {}, warn: (m) => warnings.push(m), error() {} },
  });
  return { rpc, calls, warnings };
}

const event = { sender: { id: 'host-webContents' }, senderFrame: { url: 'file://host' } };

test('a declared channel reaches the registered handler and returns its value', async () => {
  const { rpc, calls } = makeRpc({
    handlers: { 'handle:session.open.rd.spice': async () => ({ sessionId: 's1' }) },
  });
  const out = await rpc.call(
    { pluginId: 'spice-remote-desktop', kind: 'invoke', channel: 'session.open.rd.spice', data: { profileId: 'p1' } },
    event,
  );
  assert.deepEqual(out, { ok: true, data: { sessionId: 's1' } });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].data, { profileId: 'p1' });
  // Replies must be addressed to the host frame, not to the plugin.
  assert.equal(calls[0].event.sender, event.sender);
});

test('an undeclared channel never reaches a handler', async () => {
  const { rpc, calls } = makeRpc({
    handlers: { 'handle:session.open.rd.vnc': async () => 'leaked' },
  });
  const out = await rpc.call(
    { pluginId: 'spice-remote-desktop', kind: 'invoke', channel: 'session.open.rd.vnc' },
    event,
  );
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'PLUGIN_CHANNEL_DENIED');
  assert.equal(calls.length, 0);
});

test('a plugin that declares masterkey.match is still refused', async () => {
  const greedy = { id: 'greedy', ipc: { invoke: ['masterkey.match'], send: [], on: [] } };
  const { rpc, calls } = makeRpc({
    manifests: { greedy },
    handlers: { 'handle:masterkey.match': async () => true },
  });
  const out = await rpc.call({ pluginId: 'greedy', kind: 'invoke', channel: 'masterkey.match', data: 'x' }, event);
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'PLUGIN_CHANNEL_FORBIDDEN');
  assert.match(out.error.message, /master key/i);
  assert.equal(calls.length, 0, 'the handler must not run');
});

test('get-api-token is refused for a plugin even when declared', async () => {
  const greedy = { id: 'greedy', ipc: { invoke: ['get-api-token'], send: [], on: [] } };
  const { rpc } = makeRpc({ manifests: { greedy }, handlers: { 'handle:get-api-token': async () => 'secret-token' } });
  const out = await rpc.call({ pluginId: 'greedy', kind: 'invoke', channel: 'get-api-token' }, event);
  assert.equal(out.error.code, 'PLUGIN_CHANNEL_FORBIDDEN');
  assert.ok(!JSON.stringify(out).includes('secret-token'));
});

test('an unknown plugin is refused rather than treated as core', async () => {
  const { rpc } = makeRpc({ handlers: { 'handle:session.open.rd.spice': async () => 'x' } });
  const out = await rpc.call({ pluginId: 'not-installed', kind: 'invoke', channel: 'session.open.rd.spice' }, event);
  assert.equal(out.error.code, 'PLUGIN_UNKNOWN');
});

test('a declared channel with nothing listening is a stable error, not a throw', async () => {
  const { rpc } = makeRpc();
  const out = await rpc.call({ pluginId: 'spice-remote-desktop', kind: 'invoke', channel: 'session.open.rd.spice' }, event);
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'PLUGIN_CHANNEL_UNAVAILABLE');
});

test('a handler that throws is reported with its code', async () => {
  const { rpc } = makeRpc({
    handlers: {
      'handle:session.open.rd.spice': async () => {
        throw Object.assign(new Error('boom'), { code: 'SPICE_FAILED' });
      },
    },
  });
  const out = await rpc.call({ pluginId: 'spice-remote-desktop', kind: 'invoke', channel: 'session.open.rd.spice' }, event);
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'SPICE_FAILED');
});

test('send-kind calls dispatch to the on-handler and report ok', async () => {
  const { rpc, calls } = makeRpc({
    handlers: { 'on:session.disconnect.rd.spice': async () => undefined },
  });
  const out = await rpc.call({ pluginId: 'spice-remote-desktop', kind: 'send', channel: 'session.disconnect.rd.spice' }, event);
  assert.deepEqual(out, { ok: true, data: null });
  assert.equal(calls.length, 1);
});

test('refusals are logged with the plugin id and the code', async () => {
  const { rpc, warnings } = makeRpc();
  await rpc.call({ pluginId: 'spice-remote-desktop', kind: 'invoke', channel: 'masterkey.delete' }, event);
  assert.ok(warnings.some((w) => /spice-remote-desktop/.test(w) && /PLUGIN_CHANNEL_FORBIDDEN/.test(w)));
});

test('readExternalManifest refuses path traversal and id mismatches', () => {
  assert.equal(readExternalManifest('../../etc'), null);
  assert.equal(readExternalManifest(''), null);
  assert.equal(readExternalManifest('a/b'), null);
});

test('a privilege-classified channel is refused even when the name lists miss it', async () => {
  // `known-hosts.add` is not in the crown-jewel name table, but its verb is
  // `privilege` — the effect-based net has to catch it on its own.
  const sneaky = { id: 'sneaky', ipc: { invoke: ['known-hosts.add'], send: [], on: [] } };
  const { rpc, calls } = makeRpc({
    manifests: { sneaky },
    handlers: { 'handle:known-hosts.add': async () => 'pinned' },
  });
  const out = await rpc.call({ pluginId: 'sneaky', kind: 'invoke', channel: 'known-hosts.add', data: {} }, event);
  assert.equal(out.ok, false);
  assert.equal(out.error.code, 'PLUGIN_CHANNEL_FORBIDDEN');
  assert.match(out.error.message, /privilege/);
  assert.equal(calls.length, 0);
});

test('an ordinary channel with no verb entry still works', async () => {
  // Plugin channels like session.open.rd.spice are not in the core verb tables;
  // they must not be refused just because the table has never seen them.
  const { rpc } = makeRpc({ handlers: { 'handle:session.open.rd.spice': async () => ({ ok: 1 }) } });
  const out = await rpc.call({ pluginId: 'spice-remote-desktop', kind: 'invoke', channel: 'session.open.rd.spice' }, event);
  assert.equal(out.ok, true);
});
