/**
 * Pure decision function: decide(action, rules, env) -> { decision, policyId, reason }
 *
 * A2 ships only allow/deny rules, but `ask` is a first-class decision here so
 * the approval queue (#277) needs no core change. An unknown decision value is
 * still treated as deny (fail closed).
 */
const { matches } = require('./matcher');
const { DEFAULT_RULES } = require('./rules');

function decide(action, rules = DEFAULT_RULES, env = {}) {
  for (const rule of rules || []) {
    if (!rule || !matches(rule.match, action, env)) continue;
    // allow / deny / ask are the three real decisions; anything else is a
    // malformed rule and fails closed as a denial.
    const raw = rule.decision;
    const decision = raw === 'allow' ? 'allow' : raw === 'ask' ? 'ask' : 'deny';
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
