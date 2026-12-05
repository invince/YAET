/**
 * Pure decision function: decide(action, rules, env) -> { decision, policyId, reason }
 *
 * Phase A2 only knows allow / deny. An unknown rule decision is treated as
 * deny (fail closed) instead of silently allowing.
 */
const { matches } = require('./matcher');
const { DEFAULT_RULES } = require('./rules');

function decide(action, rules = DEFAULT_RULES, env = {}) {
  for (const rule of rules || []) {
    if (!rule || !matches(rule.match, action, env)) continue;
    const decision = rule.decision === 'allow' ? 'allow' : 'deny';
    return {
      decision,
      policyId: rule.id || 'unnamed-rule',
      reason: rule.reason || (decision === 'deny' ? 'Denied by policy.' : 'Allowed by policy.'),
    };
  }
  return {
    decision: 'allow',
    policyId: 'default-allow',
    reason: 'No policy rule matched.',
  };
}

module.exports = { decide };
