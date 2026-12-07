/**
 * Acceptance guard for structure doc §6/§10: one name, one schema, one handler.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getToolDefinitions, executeTool } = require('./toolDefinitions');
const { createBuiltinAiHandlers } = require('../../runtime/tools/builtin-ai');
const { createSharedTools } = require('../../runtime/tools/shared');

process.env.YAET_AUDIT_LOG_DISABLE = '1';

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

test('ai: builtin-ai handlers resolve connectors through ops, not runtime.getConnector', () => {
  const dir = path.join(__dirname, '..', '..', 'runtime', 'tools', 'builtin-ai');
  const offenders = fs.readdirSync(dir)
    .filter((name) => name.endsWith('.js') && !name.endsWith('.spec.js'))
    .filter((name) => /(?:\bruntime\.)?getConnector\s*\(/.test(fs.readFileSync(path.join(dir, name), 'utf8')));
  assert.deepEqual(offenders, [], `direct connector access in builtin-ai: ${offenders.join(', ')}`);
});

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

test('ai: executeTool audits local_execute and the builtin-ai ftp path', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-ai-audit-'));
  const prevLog = process.env.YAET_AUDIT_LOG_PATH;
  const prevDisable = process.env.YAET_AUDIT_LOG_DISABLE;
  process.env.YAET_AUDIT_LOG_PATH = path.join(tmp, 'audit.log');
  delete process.env.YAET_AUDIT_LOG_DISABLE;
  try {
    const runtime = fakeRuntime({ listFiles: async () => [{ name: 'a.txt', type: 'file', size: 1 }] });
    await executeTool(runtime, 'local_execute', { command: 'echo hi' }, {});
    await executeTool(runtime, 'ftp_list_files', { profileId: 'p1', path: '/' }, {});

    const entries = fs.readFileSync(process.env.YAET_AUDIT_LOG_PATH, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    for (const tool of ['local_execute', 'ftp_list_files']) {
      const chain = entries.filter((e) => e.tool === tool);
      assert.deepEqual(chain.map((e) => e.phase), ['ingress', 'decision', 'result'], tool);
      assert.equal(new Set(chain.map((e) => e.requestId)).size, 1, tool);
      assert.equal(chain[2].ok, true, tool);
    }
  } finally {
    if (prevLog === undefined) delete process.env.YAET_AUDIT_LOG_PATH; else process.env.YAET_AUDIT_LOG_PATH = prevLog;
    if (prevDisable === undefined) delete process.env.YAET_AUDIT_LOG_DISABLE; else process.env.YAET_AUDIT_LOG_DISABLE = prevDisable;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ai: a rejected queue approval denies before the handler runs', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-ai-approval-'));
  const prevLog = process.env.YAET_AUDIT_LOG_PATH;
  const prevDisable = process.env.YAET_AUDIT_LOG_DISABLE;
  process.env.YAET_AUDIT_LOG_PATH = path.join(tmp, 'audit.log');
  delete process.env.YAET_AUDIT_LOG_DISABLE;
  try {
    let asked = 0;
    const runtime = {
      ...fakeRuntime({}),
      approvalQueue: {
        request: async () => { asked += 1; return { approved: false, reason: 'user said no' }; },
      },
    };
    const res = await executeTool(runtime, 'local_execute', { command: 'rm -rf /' }, {});

    assert.equal(asked, 1);
    assert.equal(res.ok, false);
    // The queue's rejection is an approval refusal, not a policy refusal.
    assert.equal(res.code, 'APPROVAL_DENIED');
    assert.equal(res.policyId, 'ask-dangerous-command');

    // Deny stops before the handler, but the trail records who refused.
    const entries = fs.readFileSync(process.env.YAET_AUDIT_LOG_PATH, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(entries.map((e) => e.phase), ['ingress', 'decision', 'approval']);
    assert.equal(entries[2].decision, 'denied');
  } finally {
    if (prevLog === undefined) delete process.env.YAET_AUDIT_LOG_PATH; else process.env.YAET_AUDIT_LOG_PATH = prevLog;
    if (prevDisable === undefined) delete process.env.YAET_AUDIT_LOG_DISABLE; else process.env.YAET_AUDIT_LOG_DISABLE = prevDisable;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
