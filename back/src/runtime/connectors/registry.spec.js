const test = require('node:test');
const assert = require('node:assert/strict');
const {
  registerConnector,
  hasConnector,
  createConnector,
  listConnectors,
  resetConnectors,
} = require('./registry');

test('registry: register then create builds through the factory', () => {
  resetConnectors();
  const built = [];
  registerConnector('SSH_TERMINAL', (log, config) => {
    built.push({ log, config });
    return { kind: 'ssh', log, config };
  });
  assert.equal(hasConnector('SSH_TERMINAL'), true);
  const log = { info() {} };
  const config = { host: 'h' };
  const session = createConnector('SSH_TERMINAL', log, config);
  assert.equal(session.kind, 'ssh');
  assert.equal(session.log, log, 'the factory receives the log it was given');
  assert.equal(session.config, config);
  assert.equal(built.length, 1);
  resetConnectors();
});

test('registry: unknown type fails loudly and names the bootstrap', () => {
  resetConnectors();
  assert.equal(hasConnector('SSH_TERMINAL'), false);
  assert.throws(
    () => createConnector('SSH_TERMINAL', null, {}),
    /No connector registered for SSH_TERMINAL[\s\S]*bootstrap/,
  );
});

test('registry: registration validates its inputs', () => {
  resetConnectors();
  assert.throws(() => registerConnector('', () => ({})), /type is required/);
  assert.throws(() => registerConnector('X', null), /must be a function/);
  resetConnectors();
});

test('registry: listConnectors is sorted and reflects resets', () => {
  resetConnectors();
  registerConnector('SSH_TERMINAL', () => ({}));
  registerConnector('TELNET_TERMINAL', () => ({}));
  assert.deepEqual(listConnectors(), ['SSH_TERMINAL', 'TELNET_TERMINAL']);
  resetConnectors();
  assert.deepEqual(listConnectors(), []);
});

test('registry: last registration wins (hot re-register)', () => {
  resetConnectors();
  registerConnector('SSH_TERMINAL', () => ({ v: 1 }));
  registerConnector('SSH_TERMINAL', () => ({ v: 2 }));
  assert.deepEqual(createConnector('SSH_TERMINAL', null, {}), { v: 2 });
  resetConnectors();
});
