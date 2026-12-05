/**
 * Acceptance guard for structure doc §6/§10: one name, one schema, one handler.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { getToolDefinitions } = require('./toolDefinitions');
const { createBuiltinAiHandlers } = require('../../runtime/tools/builtin-ai');
const { createSharedTools } = require('../../runtime/tools/shared');

// After the §6/§11.1 renames every AI name that also exists for MCP/ACP comes
// from the shared implementation — there are no AI-only aliases left.
const SHARED_BACKED = [
  'local_execute',
  'scp_list_files',
  'scp_read_file',
  'scp_write_file',
  'session_attach',
  'session_send',
  'session_read',
  'session_list',
  'yaet_profiles',
];

function sharedNames() {
  const unused = () => { throw new Error('schema only'); };
  return createSharedTools({
    getMasterKey: unused,
    createSshSession: unused,
    createScpExplorer: unused,
    origin: { caller: 'ai', uiPresent: true },
  }).map((tool) => tool.name);
}

function fakeRuntime(explorer) {
  return {
    getConnector: async () => explorer,
    listProfiles: async () => ({ profiles: [] }),
    sessionRegistry: undefined,
  };
}

test('ai: tool definitions are unique and every one has a handler', () => {
  const defs = getToolDefinitions();
  const names = defs.map((d) => d.function.name);
  assert.equal(new Set(names).size, names.length, `duplicate definitions: ${names.join(',')}`);

  const handlers = createBuiltinAiHandlers({ runtime: fakeRuntime({}), sessionContext: {}, origin: { caller: 'ai', uiPresent: true } });
  const missing = names.filter((n) => typeof handlers[n] !== 'function');
  assert.deepEqual(missing, [], `definitions without a handler: ${missing.join(',')}`);
});

test('ai: the only names shared with MCP/ACP are the unified ones + session aliases', () => {
  const defNames = getToolDefinitions().map((d) => d.function.name);
  const overlap = defNames.filter((n) => sharedNames().includes(n)).sort();
  assert.deepEqual(overlap, [...SHARED_BACKED].sort());
});

test('ai: scp_* go through the shared implementation with an injected explorer', async () => {
  // No master key on purpose: the AI path injects the explorer from the live
  // connector, exactly like the acceptance criterion demands.
  const calls = [];
  const explorer = {
    listFiles: async (dir) => { calls.push(['listFiles', dir]); return [{ name: 'a.txt', type: 'file', size: 3 }]; },
  };
  const handlers = createBuiltinAiHandlers({ runtime: fakeRuntime(explorer), sessionContext: {}, origin: { caller: 'ai', uiPresent: true } });

  const res = await handlers.scp_list_files({ profileId: 'p1', path: '/data' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(calls, [['listFiles', '/data']]);
  assert.equal(res.path, '/data');
});

test('ai: scp_* fail loudly without a profileId instead of resolving credentials', async () => {
  const handlers = createBuiltinAiHandlers({ runtime: fakeRuntime({}), sessionContext: {}, origin: { caller: 'ai', uiPresent: true } });
  await assert.rejects(() => handlers.scp_list_files({ path: '/data' }), /profileId is required/);
});
