/**
 * Dispatch pipeline: the stages every agent-facing call goes through.
 *
 * Covers what the wrapper alone cannot state: audit ordering, deny short-circuit
 * (the work must never run), `ask` fail-closure, and the fact that a broken audit
 * writer cannot turn a denial into an execution.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { createAction } = require('./action');
const { dispatch } = require('./index');
const { createSharedTools } = require('../tools/shared');

const ORIGIN = { caller: 'test', uiPresent: false, chatSessionId: 'c-dispatch' };
const RULES = [
  { id: 'deny-exec-dangerous-command', decision: 'deny', reason: 'dangerous', match: { verb: 'exec', command: 'dangerous' } },
  { id: 'ask-files-delete', decision: 'ask', reason: 'needs a human', match: { verb: 'files.delete' } },
  { id: 'allow-privilege', decision: 'allow', reason: 'phase A2', match: { effect: 'privilege' } },
];

function action(tool, args = {}) {
  return createAction(tool, args, ORIGIN);
}

function recorder() {
  const events = [];
  return {
    events,
    audit: async (event) => {
      events.push(event.phase);
      return undefined;
    },
  };
}

describe('dispatch: stage order and short-circuit', () => {
  it('emits ingress, decision, result for an allowed call', async () => {
    const rec = recorder();
    let ran = 0;
    const result = await dispatch({
      action: action('local_execute', { command: 'echo hi' }),
      run: async () => {
        ran++;
        return { ok: true };
      },
      audit: rec.audit,
    });
    assert.deepEqual(rec.events, ['ingress', 'decision', 'result']);
    assert.equal(ran, 1);
    assert.deepEqual(result, { ok: true });
  });

  it('a denial never runs the work and never emits a result', async () => {
    const rec = recorder();
    let ran = 0;
    const result = await dispatch({
      action: action('local_execute', { command: 'rm -rf /var' }),
      rules: RULES,
      run: async () => {
        ran++;
        return { ok: true };
      },
      audit: rec.audit,
    });
    assert.deepEqual(rec.events, ['ingress', 'decision']);
    assert.equal(ran, 0, 'the handler must not run after a deny');
    assert.equal(result.ok, false);
    assert.equal(result.code, 'POLICY_DENIED');
    assert.equal(result.policyId, 'deny-exec-dangerous-command');
  });

  it('audit events carry the action and, on the decision stage, the verdict', async () => {
    const seen = [];
    await dispatch({
      action: action('local_execute', { command: 'echo hi' }),
      run: async () => ({ ok: true }),
      audit: (event) => seen.push(event),
    });
    assert.ok(seen[0].action && seen[0].action.tool === 'local_execute');
    assert.equal(seen[1].verdict.decision, 'allow');
    assert.ok(seen[2].result, 'the result stage carries the handler result');
  });
});

describe('dispatch: ask fails closed', () => {
  it('denies when a rule asks and no approval channel is wired', async () => {
    let ran = 0;
    const result = await dispatch({
      action: action('scp_delete_file', { path: '/tmp/x' }),
      rules: RULES,
      run: async () => {
        ran++;
        return { ok: true };
      },
    });
    assert.equal(ran, 0);
    assert.equal(result.code, 'POLICY_DENIED');
    assert.match(result.error, /no approval channel/i);
  });

  it('runs only after the approval resolves true', async () => {
    let ran = 0;
    const result = await dispatch({
      action: action('scp_delete_file', { path: '/tmp/x' }),
      rules: RULES,
      approval: async () => true,
      run: async () => {
        ran++;
        return { ok: true, deleted: true };
      },
    });
    assert.equal(ran, 1);
    assert.equal(result.deleted, true);
  });

  it('denies when the approval resolves false', async () => {
    let ran = 0;
    const result = await dispatch({
      action: action('scp_delete_file', { path: '/tmp/x' }),
      rules: RULES,
      approval: async () => false,
      run: async () => {
        ran++;
        return { ok: true };
      },
    });
    assert.equal(ran, 0);
    assert.equal(result.code, 'POLICY_DENIED');
    assert.match(result.error, /rejected/i);
  });
});

describe('dispatch: durability of the decision', () => {
  it('a throwing audit writer cannot turn a deny into an execution', async () => {
    let ran = 0;
    const result = await dispatch({
      action: action('local_execute', { command: 'rm -rf /var' }),
      rules: RULES,
      audit: () => {
        throw new Error('audit disk full');
      },
      run: async () => {
        ran++;
        return { ok: true };
      },
    });
    assert.equal(ran, 0);
    assert.equal(result.code, 'POLICY_DENIED');
  });
});

describe('dispatch: wired through the tool factories', () => {
  function shared(audit) {
    return createSharedTools({
      origin: ORIGIN,
      policyAudit: audit,
      getMasterKey: async () => null,
      createSshSession: () => {
        throw new Error('unused');
      },
      createScpExplorer: () => {
        throw new Error('unused');
      },
    });
  }

  it('a denied tool call emits ingress + decision only', async () => {
    const rec = recorder();
    const local = shared(rec.audit).find((t) => t.name === 'local_execute');
    const res = await local.handler({ command: 'rm -rf /var' });
    assert.equal(res.code, 'POLICY_DENIED');
    assert.deepEqual(rec.events, ['ingress', 'decision']);
  });

  it('an allowed tool call emits all three stages', async () => {
    const rec = recorder();
    const local = shared(rec.audit).find((t) => t.name === 'local_execute');
    const res = await local.handler({ command: 'echo dispatch' });
    assert.equal(res.ok, true);
    assert.match(res.stdout, /dispatch/);
    assert.deepEqual(rec.events, ['ingress', 'decision', 'result']);
  });
});
