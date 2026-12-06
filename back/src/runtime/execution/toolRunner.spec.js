/**
 * runTool / recordUnknownTool / recordParseError: the entry point every
 * protocol dispatch uses. There is no tool-collection wrapper any more — a
 * handler is plain, and the lifecycle is applied by the dispatcher.
 * Run: node --test back/src/runtime/execution/toolRunner.spec.js
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runTool, recordUnknownTool, recordParseError } = require('./toolRunner');
const { humanExecution } = require('./index');
const { createContext } = require('./context');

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

function unwritable() {
  const blocker = path.join(tmpDir, 'blocker');
  fs.writeFileSync(blocker, 'x');
  process.env.YAET_AUDIT_LOG_PATH = path.join(blocker, 'nested', 'audit.log');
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

describe('toolRunner: lifecycle', () => {
  it('writes ingress/decision/result with one requestId and caller = source', async () => {
    const out = await runTool({
      name: 'local_execute', args: { command: 'echo hi' }, source: 'mcp',
      execute: async () => ({ ok: true, exitCode: 0 }),
    });
    assert.deepEqual(out, { ok: true, exitCode: 0 });

    const entries = readEntries();
    assert.deepEqual(entries.map((e) => e.phase), ['ingress', 'decision', 'result']);
    assert.equal(new Set(entries.map((e) => e.requestId)).size, 1);
    for (const entry of entries) assert.equal(entry.caller, 'mcp');
    assert.equal(entries[0].verb, 'exec');
  });

  it('policy deny writes ingress + decision and never calls execute', async () => {
    let called = false;
    const res = await runTool({
      name: 'scp_delete_file', args: { path: '/x' }, source: 'mcp',
      execute: async () => { called = true; return {}; },
    });

    assert.equal(called, false);
    assert.equal(res.ok, false);
    assert.equal(res.code, 'POLICY_DENIED');
    assert.equal(res.policyId, 'deny-files-delete');
    assert.deepEqual(readEntries().map((e) => e.phase), ['ingress', 'decision']);
  });

  it('custom rules override the default rule set', async () => {
    let called = false;
    const res = await runTool({
      name: 'local_execute', args: { command: 'echo hi' }, source: 'mcp',
      rules: [{ id: 'deny-exec-custom', decision: 'deny', reason: 'custom deny', match: { verb: 'exec' } }],
      execute: async () => { called = true; return { ok: true }; },
    });

    assert.equal(called, false);
    assert.equal(res.policyId, 'deny-exec-custom');
    assert.deepEqual(readEntries().map((e) => e.phase), ['ingress', 'decision']);
  });

  it('records a thrown error as ok:false and rethrows it', async () => {
    const boom = new Error('boom');
    boom.code = 'EBOOM';
    await assert.rejects(
      runTool({ name: 'local_execute', args: { command: 'ls' }, source: 'mcp', execute: async () => { throw boom; } }),
      (err) => err === boom,
    );

    const entries = readEntries();
    assert.deepEqual(entries.map((e) => e.phase), ['ingress', 'decision', 'result']);
    const result = entries.find((e) => e.phase === 'result');
    assert.equal(result.ok, false);
    assert.equal(result.errorCode, 'EBOOM');
  });

  it('fails closed on a privilege tool when the audit trail cannot be written', async () => {
    unwritable();
    let called = false;
    const res = await runTool({
      name: 'ssh_sudo_execute', args: { command: 'id' }, source: 'mcp',
      execute: async () => { called = true; return {}; },
    });

    assert.equal(called, false);
    assert.equal(res.ok, false);
    assert.equal(res.policyId, 'audit-unavailable');
  });

  it('records the agent identity only when the caller passes one', async () => {
    await runTool({ name: 'yaet_profiles', args: {}, source: 'ai', agent: 'ai', execute: async () => ({}) });
    assert.equal(readEntries()[0].agent, 'ai');

    fs.rmSync(process.env.YAET_AUDIT_LOG_PATH, { force: true });
    await runTool({ name: 'yaet_profiles', args: {}, source: 'mcp', execute: async () => ({}) });
    assert.equal('agent' in readEntries()[0], false);
  });
});

describe('toolRunner: protocol-boundary records', () => {
  it('recordUnknownTool writes ingress + result with the source and error code', async () => {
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

  it('recordParseError keeps a single ingress entry (no result)', async () => {
    recordParseError({ source: 'acp', error: new Error('bad json') });

    const entries = readEntries();
    assert.deepEqual(entries.map((e) => e.phase), ['ingress']);
    assert.equal(entries[0].caller, 'acp');
    assert.equal(entries[0].args.parseError, 'bad json');
  });
});

describe('toolRunner: cross-layer correlation', () => {
  it('leaves parentRequestId out of a top-level call', async () => {
    await runTool({ name: 'yaet_profiles', args: {}, source: 'mcp', execute: async () => ({}) });
    for (const entry of readEntries()) {
      assert.equal('parentRequestId' in entry, false, entry.phase);
    }
  });

  it('links an agent call to the human action that triggered it', async () => {
    const outer = createContext({ source: 'ipc', actor: { kind: 'user' }, toolName: 'ai.send-chat' });
    outer.args = { messages: [] };

    await humanExecution.run({
      action: { tool: 'ai.send-chat' },
      context: outer,
      execute: async () => {
        // What the AI dispatch does inside the same async scope.
        await runTool({
          name: 'local_execute',
          args: { command: 'echo hi' },
          source: 'ai',
          agent: 'ai',
          execute: async () => ({ ok: true, exitCode: 0 }),
        });
      },
    });

    const entries = readEntries();
    const outerEntries = entries.filter((e) => e.requestId === outer.requestId);
    const innerEntries = entries.filter((e) => e.requestId !== outer.requestId);

    assert.ok(outerEntries.length >= 2, 'outer chain must be recorded');
    for (const entry of outerEntries) {
      assert.equal('parentRequestId' in entry, false, 'the root has no parent');
    }

    assert.equal(innerEntries.length, 3, 'inner chain: ingress + decision + result');
    assert.deepEqual(innerEntries.map((e) => e.phase), ['ingress', 'decision', 'result']);
    for (const entry of innerEntries) {
      assert.equal(entry.parentRequestId, outer.requestId, entry.phase);
    }
  });
});

describe('result entries do not drift between the two runners', () => {
  it('agent and human result entries carry the same field set', async () => {
    await runTool({ name: 'yaet_profiles', args: {}, source: 'mcp', execute: async () => ({ ok: true }) });

    const humanContext = createContext({ source: 'ipc', actor: { kind: 'user' }, toolName: 'known-hosts.list' });
    await humanExecution.run({
      action: { tool: 'known-hosts.list' },
      args: {},
      context: humanContext,
      execute: async () => ({ ok: true }),
    });

    const results = readEntries().filter((e) => e.phase === 'result');
    assert.equal(results.length, 2);
    const keys = (entry) => Object.keys(entry).sort();
    assert.deepEqual(keys(results[0]), keys(results[1]));
    for (const entry of results) assert.equal(entry.ok, true);
  });
});
