/**
 * Connector op contract: the runtime owns connector construction, ops owns the
 * "resolve a profile" call site. Handlers go through this so a verb/audit entry
 * can be attached without touching every tool.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createConnectorOps } = require('./connectors');

test('connectors.resolve delegates to runtime.getConnector with options', async () => {
  const calls = [];
  const ops = createConnectorOps({
    runtime: {
      getConnector: async (profileId, options) => {
        calls.push([profileId, options]);
        return { profileId };
      },
    },
  });

  const connector = await ops.resolve('p1', { fresh: true });
  assert.deepEqual(connector, { profileId: 'p1' });
  assert.deepEqual(calls, [['p1', { fresh: true }]]);
});

test('connectors.resolve requires a profileId', async () => {
  const ops = createConnectorOps({ runtime: { getConnector: async () => ({}) } });
  await assert.rejects(() => ops.resolve(), /profileId is required/);
  await assert.rejects(() => ops.resolve(''), /profileId is required/);
});

test('createConnectorOps requires a runtime with getConnector', () => {
  assert.throws(() => createConnectorOps({}), /runtime with getConnector/);
  assert.throws(() => createConnectorOps({ runtime: {} }), /runtime with getConnector/);
});
