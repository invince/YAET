/**
 * Decision step: derive the action from the tool tables, then ask the policy.
 *
 * Deriving happens exactly once per execution — the action written to the
 * write-ahead ingress line is the same object the rules are evaluated against,
 * so the trail cannot describe one action while the policy judged another.
 *
 * Adding a gate (grants, timeout, second confirmation) belongs here.
 */
const { createAction } = require('../policy/action');
const { decide: decideAction } = require('../policy/decide');
const { DEFAULT_RULES } = require('../policy/rules');
const { createPolicyEnv } = require('../policy/check');

/**
 * @returns {{tool: string, verb: string, effect: string, target: string|null, resource: string|null, origin: object}}
 */
function deriveAction({ tool, args, source }) {
  return createAction(tool, args || {}, { caller: source || 'unknown' });
}

/**
 * @returns {{action: object, verdict: {decision: string, policyId: string, reason: string}}}
 */
function decide({ action, rules, env }) {
  return {
    action,
    verdict: decideAction(action, rules || DEFAULT_RULES, env || createPolicyEnv()),
  };
}

/** Privilege escalation must not proceed when its audit evidence is missing. */
const AUDIT_UNAVAILABLE = {
  policyId: 'audit-unavailable',
  reason: 'The audit log could not be written for a privilege action.',
};

function auditUnavailable(action, ingressOk, decisionOk) {
  return (!ingressOk || !decisionOk) && action.effect === 'privilege';
}

module.exports = { deriveAction, decide, auditUnavailable, AUDIT_UNAVAILABLE };
