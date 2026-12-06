/**
 * toolRunner: wrapTools/runTool keep the AgentExecution lifecycle (ingress ->
 * decision -> result) for both pre-wrapped and bare protocol handlers.
 * Run: node --test back/src/runtime/execution/toolRunner.spec.js
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  wrapTools, isExecutionWrapped, recordUnknownTool,
} = require('./toolRunner');

let tmpDir;
let prevPath;
let prevDisable;
let prevDir;

function readEntries() {
  const file = process.env.YAET_AUDIT_LOG_PATH;
  if (!file || !fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-tool-runner-'));
  prevPath = process.env.YAET_AUDIT_LOG_PATH;
  prevDisable = process.env.YAET_AUDIT_LOG_DISABLE;
  prevDir = process.env.YAET_AUDIT_LOG_DIR;
  delete process.env.YAET_AUDIT_LOG_DISABLE;
  delete process.env.YAET_AUDIT_LOG_DIR;
  process.env.YAET_AUDIT_LOG_PATH = path.join(tmpDir, 'audit.log');
});

afterEach(() => {
  if (prevPath === undefined) delete process.env.YAET_AUDIT_LOG_PATH; else process.env.YAET_AUDIT_LOG_PATH = prevPath;
  if (prevDisable === undefined) delete process.env.YAET_AUDIT_LOG_DISABLE; else process.env.YAET_AUDIT_LOG_DISABLE = prevDisable;
  if (prevDir === undefined) delete process.env.YAET_AUDIT_LOG_DIR; else process.env.YAET_AUDIT_LOG_DIR = prevDir;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('toolRunner: wrapTools shapes', () => {
  it('wraps array and object-map inputs and marks every handler', () => {
    const list = wrapTools([
      { name: 'local_execute', description: 'd', inputSchema: { type: 'object' }, handler: async () => ({ ok: true }) },
    ], { source: 'mcp' });
    assert.equal(list.length, 1);
    assert.equal(list[0].name, 'local_execute');
    assert.equal(list[0].description, 'd');
    assert.equal(isExecutionWrapped(list[0].handler), true);

    const map = wrapTools({
      a: async () => ({ ok: true }),
      b: { description: 'd', handler: async () => ({ ok: true }) },
      c: 'passthrough',
    }, { source: 'acp' });
    assert.equal(isExecutionWrapped(map.a), true);
    assert.equal(isExecutionWrapped(map.b.handler), true);
    assert.equal(map.b.description, 'd');
    assert.equal(map.c, 'passthrough');
  });
});

describe('toolRunner: lifecycle', () => {
  it('writes ingress/decision/result with one requestId and caller = source', async () => {
    const [tool] = wrapTools([
      { name: 'local_execute', handler: async () => ({ ok: true, exitCode: 0 }) },
    ], { source: 'mcp' });

    const res = await tool.handler({ command: 'echo hi' });
    assert.deepEqual(res, { ok: true, exitCode: 0 });

    const entries = readEntries();
    assert.deepEqual(entries.map((e) => e.phase), ['ingress', 'decision', 'result']);
    assert.equal(new Set(entries.map((e) => e.requestId)).size, 1);
    for (const entry of entries) assert.equal(entry.caller, 'mcp');
  });

  it('policy deny writes ingress + decision and never calls the handler', async () => {
    const [tool] = wrapTools([
      { name: 'scp_delete_file', handler: async () => { throw new Error('must not run'); } },
    ], { source: 'mcp' });

    const res = await tool.handler({ path: '/x' });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'POLICY_DENIED');
    assert.equal(res.policyId, 'deny-files-delete');
    assert.deepEqual(readEntries().map((e) => e.phase), ['ingress', 'decision']);
  });

  it('custom rules override the default rule set', async () => {
    let called = false;
    const [tool] = wrapTools([
      { name: 'local_execute', handler: async () => { called = true; return { ok: true }; } },
    ], {
      source: 'mcp',
      rules: [{ id: 'deny-exec-custom', decision: 'deny', reason: 'custom deny', match: { verb: 'exec' } }],
    });

    const res = await tool.handler({ command: 'echo hi' });
    assert.equal(called, false);
    assert.equal(res.ok, false);
    assert.equal(res.code, 'POLICY_DENIED');
    assert.equal(res.policyId, 'deny-exec-custom');
    assert.deepEqual(readEntries().map((e) => e.phase), ['ingress', 'decision']);
  });

  it('records a thrown error as ok:false and rethrows it', async () => {
    const boom = new Error('boom');
    boom.code = 'EBOOM';
    const [tool] = wrapTools([
      { name: 'local_execute', handler: async () => { throw boom; } },
    ], { source: 'mcp' });

    await assert.rejects(tool.handler({ command: 'ls' }), (err) => err === boom);

    const entries = readEntries();
    assert.deepEqual(entries.map((e) => e.phase), ['ingress', 'decision', 'result']);
    const result = entries.find((e) => e.phase === 'result');
    assert.equal(result.ok, false);
    assert.equal(result.errorCode, 'EBOOM');
  });
});

describe('toolRunner: unknown tools', () => {
  it('recordUnknownTool writes ingress + result with the source and error code', () => {
    recordUnknownTool({
      source: 'acp', name: 'no_such_tool', args: { command: 'x' }, errorCode: 'UNKNOWN_TOOL',
    });

    const entries = readEntries();
    assert.deepEqual(entries.map((e) => e.phase), ['ingress', 'result']);
    assert.equal(entries[0].requestId, entries[1].requestId);
    for (const entry of entries) assert.equal(entry.caller, 'acp');
    assert.equal(entries[0].tool, 'no_such_tool');
    assert.equal(entries[1].ok, false);
    assert.equal(entries[1].errorCode, 'UNKNOWN_TOOL');
  });
});
