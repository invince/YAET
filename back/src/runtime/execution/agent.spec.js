/**
 * AgentExecution lifecycle: ingress -> decision -> result, deny stops at
 * decision, privilege fails closed, approval fail-closed, and the fresh-chain
 * guarantee when the same args object is reused.
 *
 * Extensibility contract (#297): a new lifecycle step (e.g. a grants check)
 * is added in runtime/execution/* only. The four dispatch points
 * (adapter/mcp/server.js, adapter/acp/server.js x2, adapter/ai/toolDefinitions.js)
 * keep calling runTool() with no changes.
 * Run: node --test back/src/runtime/execution/agent.spec.js
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { agentExecution } = require('./index');
const { normalizeAction } = require('./action');
const { createContext, currentRequestId } = require('./context');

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

function agentContext(source = 'mcp', args) {
  const context = createContext({ source, actor: { kind: 'agent', id: 'agent-1' } });
  context.args = args;
  return context;
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-exec-agent-'));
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

describe('execution: action derivation', () => {
  it('derives privilege effect for ssh_sudo_execute (single source of truth)', () => {
    const action = normalizeAction({ tool: 'ssh_sudo_execute' });
    assert.equal(action.effect, 'privilege');
    assert.equal(action.verb, 'privilege');
  });

  it('maps unknown tools to verb/effect unknown', () => {
    const action = normalizeAction({ tool: 'does_not_exist', args: {} });
    assert.equal(action.verb, 'unknown');
    assert.equal(action.effect, 'unknown');
  });
});

describe('execution: AgentExecution', () => {
  it('allow writes ingress/decision/result with one requestId and caller = source', async () => {
    const action = normalizeAction({ tool: 'local_execute', args: { command: 'ls' } });
    const context = agentContext('mcp', { command: 'ls' });
    const res = await agentExecution.run({ action, args: context.args, context, execute: async () => ({ ok: true }) });
    assert.deepEqual(res, { ok: true });

    const entries = readEntries();
    assert.deepEqual(entries.map((e) => e.phase), ['ingress', 'decision', 'result']);
    assert.equal(new Set(entries.map((e) => e.requestId)).size, 1);
    for (const entry of entries) assert.equal(entry.caller, 'mcp');
  });

  it('deny writes exactly ingress + decision and never calls execute', async () => {
    const action = normalizeAction({ tool: 'scp_delete_file', args: { path: '/x' } });
    const context = agentContext('mcp', { path: '/x' });
    let called = false;
    const res = await agentExecution.run({
      action,
      args: context.args,
      context,
      execute: async () => { called = true; return {}; },
    });
    assert.equal(called, false);
    assert.equal(res.ok, false);
    assert.equal(res.code, 'POLICY_DENIED');
    assert.equal(res.policyId, 'deny-files-delete');
    assert.deepEqual(readEntries().map((e) => e.phase), ['ingress', 'decision']);
  });

  it('ask with approval passes executes once and writes four entries', async () => {
    const action = normalizeAction({ tool: 'local_execute', args: { command: 'ls' } });
    const context = agentContext('acp', { command: 'ls' });
    context.rules = [{ id: 'ask-exec', decision: 'ask', reason: 'review', match: { verb: 'exec' } }];
    let approvals = 0;
    context.approval = async () => { approvals += 1; return true; };
    let calls = 0;
    const res = await agentExecution.run({
      action,
      args: context.args,
      context,
      execute: async () => { calls += 1; return { ok: true }; },
    });
    assert.equal(calls, 1);
    assert.equal(approvals, 1);
    assert.deepEqual(res, { ok: true });
    // The approval row is what makes "a human said yes" auditable at all.
    const entries = readEntries();
    assert.deepEqual(entries.map((e) => e.phase), ['ingress', 'decision', 'approval', 'result']);
    const approval = entries.find((e) => e.phase === 'approval');
    assert.equal(approval.decision, 'granted');
    assert.equal(approval.policyId, 'ask-exec');
    assert.equal(approval.tool, 'local_execute');
    assert.equal(approval.requestId, entries[0].requestId, 'the approval row joins the same execution');
  });

  it('ask without an approval channel fails closed', async () => {
    const action = normalizeAction({ tool: 'local_execute', args: { command: 'ls' } });
    const context = agentContext('mcp', { command: 'ls' });
    context.rules = [{ id: 'ask-exec', decision: 'ask', reason: 'review', match: { verb: 'exec' } }];
    let called = false;
    const res = await agentExecution.run({
      action,
      args: context.args,
      context,
      execute: async () => { called = true; return {}; },
    });
    assert.equal(called, false);
    assert.equal(res.ok, false);
    // Policy said "ask"; nobody could answer. That is an approval refusal, not a
    // policy refusal — the agent's remediation differs.
    assert.equal(res.code, 'APPROVAL_DENIED');
    assert.equal(res.policyId, 'ask-exec');
    const approval = readEntries().find((e) => e.phase === 'approval');
    assert.equal(approval.decision, 'denied');
    assert.equal(approval.via, 'headless');
  });

  it('headless ask runs only with headless:"allow" AND acknowledgeRisk', async () => {
    const action = normalizeAction({ tool: 'local_execute', args: { command: 'ls' } });
    const make = (acknowledged) => {
      const context = agentContext('mcp', { command: 'ls' });
      context.rules = [{ id: 'ask-exec', decision: 'ask', reason: 'review', match: { verb: 'exec' } }];
      context.env = { policyDefaults: { headless: 'allow', ui: 'ask' }, policyAcknowledgedRisk: acknowledged };
      return context;
    };

    let calls = 0;
    const ok = await agentExecution.run({
      action,
      args: { command: 'ls' },
      context: make(true),
      execute: async () => { calls += 1; return { ok: true }; },
    });
    assert.deepEqual(ok, { ok: true });
    assert.equal(calls, 1);

    const denied = await agentExecution.run({
      action,
      args: { command: 'ls' },
      context: make(false),
      execute: async () => { calls += 1; return { ok: true }; },
    });
    assert.equal(denied.ok, false);
    assert.equal(calls, 1);
  });

  it('ui:"allow" skips the approval prompt', async () => {
    const action = normalizeAction({ tool: 'local_execute', args: { command: 'ls' } });
    const context = agentContext('acp', { command: 'ls' });
    context.rules = [{ id: 'ask-exec', decision: 'ask', reason: 'review', match: { verb: 'exec' } }];
    context.env = { policyDefaults: { headless: 'deny', ui: 'allow' } };
    let approvals = 0;
    context.approval = async () => { approvals += 1; return true; };
    let calls = 0;
    const res = await agentExecution.run({
      action,
      args: { command: 'ls' },
      context,
      execute: async () => { calls += 1; return { ok: true }; },
    });
    assert.deepEqual(res, { ok: true });
    assert.equal(approvals, 0);
    assert.equal(calls, 1);
  });

  it('ask with a rejecting approval fails closed', async () => {
    const action = normalizeAction({ tool: 'local_execute', args: { command: 'ls' } });
    const context = agentContext('mcp', { command: 'ls' });
    context.rules = [{ id: 'ask-exec', decision: 'ask', reason: 'review', match: { verb: 'exec' } }];
    context.approval = async () => false;
    let called = false;
    const res = await agentExecution.run({
      action,
      args: context.args,
      context,
      execute: async () => { called = true; return {}; },
    });
    assert.equal(called, false);
    assert.equal(res.ok, false);
    assert.equal(res.policyId, 'ask-exec');
    assert.equal(res.code, 'APPROVAL_DENIED', 'a human refusal must not read as POLICY_DENIED');
    const entries = readEntries();
    assert.deepEqual(entries.map((e) => e.phase), ['ingress', 'decision', 'approval']);
    assert.equal(entries[2].decision, 'denied');
    assert.equal(entries[2].policyId, 'ask-exec');
  });

  it('distinguishes expired and cancelled approvals from a denial', async () => {
    const cases = [
      [{ approved: false, reason: 'expired' }, 'APPROVAL_EXPIRED', 'expired'],
      [{ approved: false, reason: 'cancelled' }, 'APPROVAL_CANCELLED', 'cancelled'],
      // An unknown reason must not invent a code: fall back to denied.
      [{ approved: false, reason: 'bored' }, 'APPROVAL_DENIED', 'denied'],
    ];
    for (const [answer, code, decision] of cases) {
      const context = agentContext('acp', { command: 'ls' });
      context.rules = [{ id: 'ask-exec', decision: 'ask', reason: 'review', match: { verb: 'exec' } }];
      context.approval = async () => answer;
      const res = await agentExecution.run({
        action: normalizeAction({ tool: 'local_execute', args: { command: 'ls' } }),
        args: { command: 'ls' },
        context,
        execute: async () => ({ ok: true }),
      });
      assert.equal(res.code, code, `answer ${JSON.stringify(answer)}`);
      // Same file for all three iterations: read the row this run just wrote.
      const approvals = readEntries().filter((e) => e.phase === 'approval');
      assert.equal(approvals.at(-1).decision, decision, `answer ${JSON.stringify(answer)}`);
    }
  });

  it('a throwing approval channel fails closed as cancelled', async () => {
    const context = agentContext('acp', { command: 'ls' });
    context.rules = [{ id: 'ask-exec', decision: 'ask', reason: 'review', match: { verb: 'exec' } }];
    context.approval = async () => { throw new Error('ipc gone'); };
    let called = false;
    const res = await agentExecution.run({
      action: normalizeAction({ tool: 'local_execute', args: { command: 'ls' } }),
      args: { command: 'ls' },
      context,
      execute: async () => { called = true; return {}; },
    });
    assert.equal(called, false);
    assert.equal(res.code, 'APPROVAL_CANCELLED');
    assert.equal(readEntries().filter((e) => e.phase === 'approval').at(-1).decision, 'cancelled');
  });

  it('rethrows execute errors after writing a failed result', async () => {
    const action = normalizeAction({ tool: 'local_execute', args: { command: 'ls' } });
    const context = agentContext('mcp', { command: 'ls' });
    const boom = new Error('boom');
    boom.code = 'EBOOM';
    await assert.rejects(
      agentExecution.run({ action, args: context.args, context, execute: async () => { throw boom; } }),
      (err) => err === boom,
    );
    const result = readEntries().find((e) => e.phase === 'result');
    assert.equal(result.ok, false);
    assert.equal(result.errorCode, 'EBOOM');
  });

  it('fails closed on privilege when the audit trail cannot be written', async () => {
    const blocker = path.join(tmpDir, 'blocker');
    fs.writeFileSync(blocker, 'x');
    process.env.YAET_AUDIT_LOG_PATH = path.join(blocker, 'nested', 'audit.log');

    const action = normalizeAction({ tool: 'ssh_sudo_execute', args: { command: 'id' } });
    const context = agentContext('mcp', { command: 'id' });
    let called = false;
    const res = await agentExecution.run({
      action,
      args: context.args,
      context,
      execute: async () => { called = true; return {}; },
    });
    assert.equal(called, false);
    assert.equal(res.ok, false);
    assert.equal(res.policyId, 'audit-unavailable');
  });

  it('does not reuse a completed chain when the same args object is run twice', async () => {
    const args = { command: 'echo hi' };
    const action = normalizeAction({ tool: 'local_execute', args });
    const run = () => agentExecution.run({
      action,
      args,
      context: agentContext('mcp', args),
      execute: async () => ({ ok: true }),
    });
    await run();
    await run();

    const entries = readEntries();
    const ids = [...new Set(entries.map((e) => e.requestId))];
    assert.equal(ids.length, 2, 'each call needs its own requestId');
    for (const id of ids) {
      const phases = entries.filter((e) => e.requestId === id).map((e) => e.phase);
      assert.deepEqual(phases, ['ingress', 'decision', 'result'], id);
    }
  });

  it('exposes the context requestId to execute via the async-local store', async () => {
    const action = normalizeAction({ tool: 'local_execute', args: { command: 'ls' } });
    const context = agentContext('mcp', { command: 'ls' });
    let seen = null;
    await agentExecution.run({
      action,
      args: context.args,
      context,
      execute: async () => { seen = currentRequestId(); return { ok: true }; },
    });
    assert.equal(seen, context.requestId);
  });
});

describe('execution: caller cannot relabel an action', () => {
  it('fails closed on a privilege tool even when the caller labels it as a read', async () => {
    const blocker = path.join(tmpDir, 'blocker');
    fs.writeFileSync(blocker, 'x');
    process.env.YAET_AUDIT_LOG_PATH = path.join(blocker, 'nested', 'audit.log');

    // The caller lies about the effect; the policy tables must win.
    const action = { tool: 'ssh_sudo_execute', verb: 'exec.read', effect: 'read', target: 'x' };
    const context = agentContext('mcp', { command: 'id' });
    let called = false;
    const res = await agentExecution.run({
      action,
      args: context.args,
      context,
      execute: async () => { called = true; return { ok: true }; },
    });

    assert.equal(called, false);
    assert.equal(res.ok, false);
    assert.equal(res.policyId, 'audit-unavailable');
  });

  it('records an in-band failure result as ok:false', async () => {
    const action = normalizeAction({ tool: 'local_execute', args: { command: 'false' } });
    const context = agentContext('mcp', { command: 'false' });
    await agentExecution.run({
      action,
      args: context.args,
      context,
      execute: async () => ({ ok: false, exitCode: 1 }),
    });

    const result = readEntries().find((e) => e.phase === 'result');
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 1);
  });
});
