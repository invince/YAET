/**
 * Decision step: derive the action from the tool tables, then ask the policy
 * for a verdict. Kept separate from the run loop so adding a gate (grants,
 * timeout, second confirmation) touches only this file.
 */
const { createAction } = require('../policy/action');
const { checkPolicy } = require('../policy/check');

/**
 * @returns {{action: object, verb: string, effect: string, target: string|null, resource: string|null}}
 */
function deriveAction({ action, args, source }) {
  return createAction(action.tool, args || {}, { caller: source || 'unknown' });
}

/**
 * @returns {{action: object, verdict: {decision:string, policyId:string, reason:string}}}
 */
function decide({ action, args, source, rules, env }) {
  const derived = deriveAction({ action, args, source });
  const verdict = checkPolicy(derived.tool, args || {}, {
    origin: { caller: source || 'unknown' },
    rules,
    env,
  });
  return { action: verdict.action || derived, verdict };
}

module.exports = { deriveAction, decide };
