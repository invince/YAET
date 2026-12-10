const { VERB, EFFECT, TOOL_VERBS, EFFECT_BY_VERB, createAction, verbForTool, effectForVerb, assertOrigin } = require('./action');
const { matches, isInsideRoots } = require('./matcher');
const { decide } = require('./decide');
const { DEFAULT_RULES } = require('./rules');
const { checkPolicy, createPolicyEnv, DEFAULT_LOCAL_WRITE_ROOT } = require('./check');
const { policyDenialResult, hintFor } = require('./denial');
const { isDangerousCommand, sanitizeCommandRules, DEFAULT_COMMAND_RULES } = require('./command');
const { GrantStore, scopeMatches, scopesForAction, POLICY_GRANTS_FILE, DEFAULT_GRANT_TTL_MS } = require('./grants');
const { PolicyStore, POLICY_FILE, DEFAULT_POLICY, effectiveRules, migrateSafetyRules, normalizePolicy } = require('./policyConfig');

module.exports = {
  VERB,
  EFFECT,
  TOOL_VERBS,
  EFFECT_BY_VERB,
  createAction,
  verbForTool,
  effectForVerb,
  assertOrigin,
  matches,
  isInsideRoots,
  decide,
  DEFAULT_RULES,
  hintFor,
  checkPolicy,
  policyDenialResult,
  createPolicyEnv,
  DEFAULT_LOCAL_WRITE_ROOT,
  isDangerousCommand,
  sanitizeCommandRules,
  DEFAULT_COMMAND_RULES,
  GrantStore,
  scopeMatches,
  scopesForAction,
  POLICY_GRANTS_FILE,
  DEFAULT_GRANT_TTL_MS,
  PolicyStore,
  POLICY_FILE,
  DEFAULT_POLICY,
  effectiveRules,
  migrateSafetyRules,
  normalizePolicy,
};
