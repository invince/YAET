const test = require('node:test');
const assert = require('node:assert/strict');
const { createLocalHandlers } = require('./local');

function fakeRuntime(cwdFromTab) {
  return {
    sessionRegistry: {
      get: (id) => (id === 'tab-1' && cwdFromTab
        ? { session: { getShellCwd: () => cwdFromTab } }
        : null),
    },
    // The AI local_execute must not need a connector at all any more.
    getConnector: () => { throw new Error('local_execute must not resolve a connector'); },
  };
}

test('builtin-ai local_execute delegates to the shared implementation', async () => {
  const handlers = createLocalHandlers({ runtime: fakeRuntime(), sessionContext: {} });
  const res = await handlers.local_execute({ command: 'echo shared-path' });
  assert.equal(res.ok, true);
  assert.match(res.stdout, /shared-path/);
  assert.equal(typeof res.cwd, 'string', 'cwd is echoed back for the model');
});

test('builtin-ai local_execute runs in the active tab cwd when there is one', async () => {
  const handlers = createLocalHandlers({
    runtime: fakeRuntime('/tmp'),
    sessionContext: { activeTabId: 'tab-1' },
  });
  const res = await handlers.local_execute({ command: 'pwd' });
  assert.equal(res.ok, true);
  assert.equal(res.cwd, '/tmp');
  assert.match(res.stdout.trim(), /\/tmp$/);
});

test('builtin-ai local_execute honours an explicit cwd over the tab cwd', async () => {
  const handlers = createLocalHandlers({
    runtime: fakeRuntime('/tmp'),
    sessionContext: { activeTabId: 'tab-1' },
  });
  const res = await handlers.local_execute({ command: 'pwd', cwd: '/' });
  assert.equal(res.cwd, '/');
  assert.match(res.stdout.trim(), /^\/$/m);
});

test('builtin-ai local_execute still reports a nonzero exit as ok:true', async () => {
  const handlers = createLocalHandlers({ runtime: fakeRuntime(), sessionContext: {} });
  const res = await handlers.local_execute({ command: 'exit 3' });
  assert.equal(res.ok, true);
  assert.equal(res.exitCode, 3);
});
