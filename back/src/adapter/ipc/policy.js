/**
 * IPC adapter for the execution-policy UI (#279).
 *
 * Read/write surface only:
 * - invoke 'policy.get'                    -> { policy, effectiveRules, grants }
 * - invoke 'policy.set-builtin-decision'   { id, decision } -> snapshot
 * - invoke 'policy.revoke-grant'           { id } -> snapshot
 * - invoke 'policy.revoke-grant-prefix'    { prefix } -> snapshot
 *
 * policy.json stays the source of truth; this never touches settings.json.
 */
const { ipcMain } = require('electron');

const DECISIONS = new Set(['allow', 'deny', 'ask']);

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function snapshot(runtime) {
  const policy = runtime.policyStore.get();
  return {
    policy: clone(policy),
    effectiveRules: clone(runtime.policyStore.getEffectiveRules()),
    grants: clone(runtime.grantStore.list()),
  };
}

function initPolicyIpcHandler(log, runtime) {
  ipcMain.handle('policy.get', () => snapshot(runtime));

  ipcMain.handle('policy.set-builtin-decision', async (_event, data = {}) => {
    const id = String(data.id || '');
    const decision = String(data.decision || '');
    if (!id) throw new Error('policy.set-builtin-decision requires { id }');
    if (!DECISIONS.has(decision)) throw new Error(`invalid decision: ${decision}`);

    const policy = clone(runtime.policyStore.get());
    policy.rules = Array.isArray(policy.rules) ? policy.rules : [];
    const existing = policy.rules.find((rule) => rule.id === id && rule.source === 'builtin');
    if (existing) {
      existing.decision = decision;
    } else {
      const effective = runtime.policyStore.getEffectiveRules().find((rule) => rule.id === id);
      if (!effective) throw new Error(`unknown builtin rule: ${id}`);
      policy.rules.push({
        id,
        source: 'builtin',
        since: 1,
        when: clone(effective.match || {}),
        decision,
      });
    }
    await runtime.policyStore.save(policy);
    log.info(`[policy] builtin rule ${id} -> ${decision}`);
    return snapshot(runtime);
  });

  ipcMain.handle('policy.revoke-grant', async (_event, data = {}) => {
    const id = String(data.id || '');
    if (!id) throw new Error('policy.revoke-grant requires { id }');
    await runtime.grantStore.revoke(id);
    log.info(`[policy] revoked grant ${id}`);
    return snapshot(runtime);
  });

  ipcMain.handle('policy.revoke-grant-prefix', async (_event, data = {}) => {
    const prefix = String(data.prefix || '');
    if (!prefix) throw new Error('policy.revoke-grant-prefix requires { prefix }');
    await runtime.grantStore.revokeScopePrefix(prefix);
    if (runtime.approvalQueue && runtime.approvalQueue.grants) {
      // Also drop any in-memory fallback entries; the persistent store was
      // already updated above.
      for (const key of Array.from(runtime.approvalQueue.grants.keys())) {
        if (key.startsWith(prefix)) runtime.approvalQueue.grants.delete(key);
      }
    }
    log.info(`[policy] revoked grants with prefix ${prefix}`);
    return snapshot(runtime);
  });

  log.info('[policy] IPC handlers registered');
}

module.exports = { initPolicyIpcHandler };
