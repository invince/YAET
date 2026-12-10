/**
 * One policy decision point: derive the action from a tool name + args, then
 * run it through the rule table. Callers use this to ask "what would happen"
 * without wiring a handler — the lifecycle lives in runtime/execution.
 */
const os = require('node:os');
const path = require('node:path');
const { createAction } = require('./action');
const { decide } = require('./decide');
const { DEFAULT_RULES } = require('./rules');

const DEFAULT_LOCAL_WRITE_ROOT = path.join(os.homedir(), 'yaet-downloads');

function createPolicyEnv(overrides = {}) {
  const home = overrides.home || os.homedir();
  const roots = overrides.localWriteRoots
    || (overrides.downloadDir ? [overrides.downloadDir] : [path.join(home, 'yaet-downloads')]);
  return {
    home,
    localWriteRoots: roots,
    commandRules: overrides.commandRules,
    log: overrides.log,
    ...overrides,
  };
}

/**
 * Evaluate the policy for one call without invoking a handler.
 * @returns {{action: object, decision: string, policyId: string, reason: string}}
 */
function checkPolicy(toolName, args, { origin, rules = DEFAULT_RULES, env } = {}) {
  const action = createAction(toolName, args || {}, origin);
  const verdict = decide(action, rules, env || createPolicyEnv());
  return { action, ...verdict };
}

module.exports = {
  checkPolicy,
  createPolicyEnv,
  DEFAULT_LOCAL_WRITE_ROOT,
};
