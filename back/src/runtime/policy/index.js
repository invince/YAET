const { VERB, EFFECT, TOOL_VERBS, EFFECT_BY_VERB, createAction, verbForTool, effectForVerb, assertOrigin } = require('./action');
const { matches, isInsideRoots } = require('./matcher');
const { decide } = require('./decide');
const { DEFAULT_RULES } = require('./rules');
const { withPolicy, checkPolicy, policyDenialResult, createPolicyEnv, POLICY_WRAPPED } = require('./withPolicy');
const { hintFor } = require('./denial');
const { isDangerousCommand, sanitizeCommandRules, DEFAULT_COMMAND_RULES } = require('./command');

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
  withPolicy,
  hintFor,
  checkPolicy,
  policyDenialResult,
  createPolicyEnv,
  POLICY_WRAPPED,
  isDangerousCommand,
  sanitizeCommandRules,
  DEFAULT_COMMAND_RULES,
};
