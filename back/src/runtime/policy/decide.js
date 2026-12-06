/**
 * Pure decision function: decide(action, rules, env) -> { decision, policyId, reason }
 *
 * Knows allow / deny / ask. An unknown rule decision is treated as deny (fail
 * closed) instead of silently allowing.
 */
const { matches } = require('./matcher');
const { DEFAULT_RULES } = require('./rules');

function decide(action, rules = DEFAULT_RULES, env = {}) {
  for (const rule of rules || []) {
    if (!rule || !matches(rule.match, action, env)) continue;
    const decision = rule.decision === 'allow' || rule.decision === 'ask' ? rule.decision : 'deny';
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
