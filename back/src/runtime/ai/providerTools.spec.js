const { test } = require('node:test');
const assert = require('node:assert/strict');
const { allowedToolNames, filterToolDefinitions } = require('./providerTools');

const ai = {
  activeProviderId: 'a',
  providers: [
    { id: 'a', enabledTools: null },
    { id: 'b', enabledTools: ['local_execute', 'yaet_profiles'] },
  ],
};

test('allowedToolNames is null for an unrestricted or unknown provider', () => {
  assert.equal(allowedToolNames(ai, 'a'), null);
  assert.equal(allowedToolNames(ai, 'missing'), null);
  assert.equal(allowedToolNames(null, 'a'), null);
});

test('allowedToolNames returns the whitelist of a restricted provider', () => {
  const allowed = allowedToolNames(ai, 'b');
  assert.deepEqual([...allowed].sort(), ['local_execute', 'yaet_profiles']);
  // falls back to the active provider when no id is given
  assert.deepEqual(
    [...allowedToolNames({ ...ai, activeProviderId: 'b' })].sort(),
    [...allowedToolNames(ai, 'b')].sort(),
  );
});

test('filterToolDefinitions keeps everything without a whitelist', () => {
  const defs = [{ name: 'local_execute' }, { name: 'scp_list_files' }];
  assert.equal(filterToolDefinitions(defs, null), defs);
});

test('filterToolDefinitions drops tools outside the whitelist', () => {
  const defs = [{ name: 'local_execute' }, { name: 'scp_list_files' }, { name: 'yaet_profiles' }];
  const filtered = filterToolDefinitions(defs, allowedToolNames(ai, 'b'));
  assert.deepEqual(filtered.map((d) => d.name), ['local_execute', 'yaet_profiles']);
});
