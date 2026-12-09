const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const handlers = {};
require.cache[require.resolve('electron')] = {
  exports: {
    ipcMain: {
      handle: (channel, fn) => { handlers[channel] = fn; },
    },
  },
  loaded: true,
};

const { initPolicyIpcHandler } = require('./policy');

function makeRuntime(overrides = {}) {
  const s = {
    rules: overrides.policyRules ||
      [{ id: 'rule1', source: 'external', match: { path: '/test' }, decision: 'allow' },
      { id: 'rule2', source: 'builtin', match: { port: 8080 }, decision: 'deny' }],
    effectiveRules: overrides.effectiveRules ||
      [{ id: 'rule1', source: 'builtin', match: { path: '/test' }, decision: 'allow' },
      { id: 'rule2', source: 'builtin', match: { port: 8080 }, decision: 'deny' }],
  };

  const calls = { revoke: [], revokeScopePrefix: [], save: [] };
  const grantStore = {
    list: () => [],
    revoke: async (id) => { calls.revoke.push(id); },
    revokeScopePrefix: async (prefix) => { calls.revokeScopePrefix.push(prefix); },
  };

  let aqRaw = overrides.approvalQueue;
  const approvalQueue = {
    grants: (() => {
      if (aqRaw === undefined) return new Map();
      if (aqRaw instanceof Map) return aqRaw;
      if (aqRaw && typeof aqRaw.grants === 'Map') return aqRaw.grants;
      return new Map(Object.entries(aqRaw).map(([k, v]) => [k, v]));
    })(),
  };

  const policyStore = {
    get: () => ({
      defaults: {},
      rules: [...s.rules],
    }),
    getEffectiveRules: () => [...s.effectiveRules],
    save: overrides.savePolicyStore || ((policy) => {
      calls.save.push(policy);
      s.rules = policy.rules.map(r => ({ ...r }));
      if (policy.effectiveRules) {
        s.effectiveRules = policy.effectiveRules.map(r => ({ ...r }));
      }
    }),
  };

  return { policyStore, grantStore, approvalQueue, calls };
}

const log = { info: () => {}, warn: () => {}, error: () => {} };

describe('policy IPC adapter', () => {
  it('policy.get returns policy, effective rules and grants', async () => {
    const runtime = makeRuntime();
    initPolicyIpcHandler(log, runtime);
    const result = await handlers['policy.get'](null);
    assert.strictEqual(typeof result.policy, 'object');
    assert.strictEqual(typeof result.effectiveRules, 'object');
    assert.strictEqual(typeof result.grants, 'object');
  });

  it('the snapshot is a clone (mutating it does not touch the stores)', async () => {
    const runtime = makeRuntime();
    initPolicyIpcHandler(log, runtime);
    const result = await handlers['policy.get'](null);
    const originalRules = JSON.stringify(runtime.policyStore.get().rules);
    result.policy.rules.push({ fake: true });
    assert.deepEqual(JSON.stringify(runtime.policyStore.get().rules), originalRules);
  });

  it('rejects a missing id', async () => {
    const runtime = makeRuntime();
    initPolicyIpcHandler(log, runtime);
    await assert.rejects(
      async () => await handlers['policy.set-builtin-decision'](null),
      /requires \{ id \}/
    );
  });

  it('rejects an unknown decision', async () => {
    const runtime = makeRuntime();
    initPolicyIpcHandler(log, runtime);
    await assert.rejects(
      async () => await handlers['policy.set-builtin-decision'](null, { id: 'test', decision: 'maybe' }),
      /invalid decision/
    );
  });

  it('rejects an unknown builtin rule', async () => {
    const runtime = makeRuntime();
    initPolicyIpcHandler(log, runtime);
    await assert.rejects(
      async () => await handlers['policy.set-builtin-decision'](null, { id: 'rule3', decision: 'allow' }),
      /unknown builtin rule/
    );
  });

  it('updates an existing builtin rule in place', async () => {
    const runtime = makeRuntime({
      policyRules: [
        { id: 'rule2', source: 'builtin', match: { port: 8080 }, decision: 'deny' },
      ],
      effectiveRules: [
        { id: 'rule2', source: 'builtin', match: { port: 8080 }, decision: 'deny' },
      ],
    });
    initPolicyIpcHandler(log, runtime);
    const result = await handlers['policy.set-builtin-decision'](null, { id: 'rule2', decision: 'allow' });
    assert.equal(result.policy.rules[0].decision, 'allow');
    assert.equal(runtime.calls.save.length, 1, 'the in-place edit is persisted');
  });

  it('appends an override that keeps the effective matcher', async () => {
    const runtime = makeRuntime({
      policyRules: [
        { id: 'rule1', source: 'external', match: { path: '/test' }, decision: 'allow' },
      ],
      effectiveRules: [
        { id: 'rule1', source: 'builtin', match: { path: '/test' }, decision: 'allow' },
      ],
    });
    initPolicyIpcHandler(log, runtime);
    const result = await handlers['policy.set-builtin-decision'](null, { id: 'rule1', decision: 'deny' });
    const newRule = result.policy.rules.find((r) => r.source === 'builtin' && r.id === 'rule1');
    assert.ok(newRule, 'builtin rule1 should exist in policy');
    assert.strictEqual(newRule.decision, 'deny');
    assert.strictEqual(newRule.source, 'builtin');
    assert.ok(newRule.when, 'rule1 should have when property');
    if (newRule.when) {
      assert.deepEqual(newRule.when, { path: '/test' });
    }
  });

  it('persists through policyStore.save and returns the new snapshot', async () => {
    const runtime = makeRuntime();
    initPolicyIpcHandler(log, runtime);
    const result = await handlers['policy.set-builtin-decision'](null, { id: 'rule2', decision: 'allow' });

    assert.equal(runtime.calls.save.length, 1, 'the policy must be persisted');
    const persisted = runtime.calls.save[0].rules.find((r) => r.id === 'rule2');
    assert.equal(persisted.decision, 'allow');
    const returned = result.policy.rules.find((r) => r.id === 'rule2');
    assert.equal(returned.decision, 'allow', 'the returned snapshot reflects the write');
  });

  it('rejects an empty id', async () => {
    const runtime = makeRuntime();
    initPolicyIpcHandler(log, runtime);
    await assert.rejects(
      async () => await handlers['policy.revoke-grant'](null),
      /requires \{ id \}/
    );
  });

  it('revokes the grant through the store', async () => {
    const runtime = makeRuntime();
    initPolicyIpcHandler(log, runtime);
    await handlers['policy.revoke-grant'](null, { id: 'some-grant' });
    assert.deepEqual(runtime.calls.revoke, ['some-grant']);
  });

  it('rejects an empty prefix', async () => {
    const runtime = makeRuntime();
    initPolicyIpcHandler(log, runtime);
    await assert.rejects(
      async () => await handlers['policy.revoke-grant-prefix'](null),
      /requires \{ prefix \}/
    );
  });

  it('clears the persistent store and only the matching in-memory grants', async () => {
    const rt = makeRuntime({
      approvalQueue: new Map([['s1:a', 1], ['s1:b', 1], ['s2:c', 1]]),
    });
    initPolicyIpcHandler(log, rt);
    await handlers['policy.revoke-grant-prefix'](null, { prefix: 's1' });
    assert.deepEqual(rt.calls.revokeScopePrefix, ['s1'], 'the persistent store is told to drop the prefix');
    const remaining = Array.from(rt.approvalQueue.grants.keys());
    assert.deepEqual(remaining, ['s2:c']);
  });

  it('works when approvalQueue is absent', async () => {
    const rt = makeRuntime({ approvalQueue: undefined });
    initPolicyIpcHandler(log, rt);
    await handlers['policy.get'](null);
    await handlers['policy.revoke-grant-prefix'](null, { prefix: 's1' });
  });
});