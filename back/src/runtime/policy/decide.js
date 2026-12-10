/**
 * Pure decision function: decide(action, rules, env) -> { decision, policyId, reason }
 *
 * Knows allow / deny / ask. An unknown rule decision is treated as deny (fail
 * closed) instead of silently allowing.
 *
 * Grants are consulted after the rule table on purpose: a grant may relax an
 * `ask` (or a no-match) to `allow`, but it can never turn a `deny` into an
 * allow. Builtin deny rules are the floor.
 */
const { matches } = require('./matcher');
const { DEFAULT_RULES } = require('./rules');

/** The `ask` banner must not say "Allowed" before the user has approved it. */
function defaultReason(decision) {
  if (decision === 'deny') return 'Denied by policy.';
  if (decision === 'ask') return 'Requires approval.';
  return 'Allowed by policy.';
}

function grantFor(action, env) {
  const grants = env && env.grants;
  if (!grants) return null;
  const target = {
    ...(action || {}),
    path: action && action.resource,
    profileId: env.profileId,
    sessionId: env.sessionId,
    tunnelId: env.tunnelId,
    srcIP: env.srcIP,
  };
  if (typeof grants.find === 'function') return grants.find(target);
  if (Array.isArray(grants)) {
    const { scopeMatches } = require('./grants');
    return grants.find((grant) => grant && scopeMatches(grant.scope, target)) || null;
  }
  return null;
}

function decide(action, rules = DEFAULT_RULES, env = {}) {
  let verdict = {
    decision: 'allow',
    policyId: 'default-allow',
    reason: 'No policy rule matched.',
  };
  for (const rule of rules || []) {
    if (!rule || !matches(rule.match, action, env)) continue;
    const decision = rule.decision === 'allow' || rule.decision === 'ask' ? rule.decision : 'deny';
    verdict = {
      decision,
      policyId: rule.id || 'unnamed-rule',
      reason: rule.reason || defaultReason(decision),
    };
    break;
  }

  if (verdict.decision === 'deny') return verdict;
  if (verdict.decision === 'ask') {
    const grant = grantFor(action, env);
    if (grant) {
      return {
        decision: 'allow',
        policyId: `grant:${grant.id}`,
        reason: `Grant ${grant.scope} allows this action.`,
      };
    }
  }
  return verdict;
}

module.exports = { decide };
