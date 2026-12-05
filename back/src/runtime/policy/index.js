const { VERB, EFFECT, TOOL_VERBS, EFFECT_BY_VERB, createAction, verbForTool, effectForVerb, assertOrigin } = require('./action');
const { matches, isInsideRoots } = require('./matcher');
const { decide } = require('./decide');
const { DEFAULT_RULES } = require('./rules');
const { withPolicy, checkPolicy, policyDenialResult, createPolicyEnv } = require('./withPolicy');
const { dispatch } = require('./dispatch');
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
  dispatch,
  hintFor,
  checkPolicy,
  policyDenialResult,
  createPolicyEnv,
  isDangerousCommand,
  sanitizeCommandRules,
  DEFAULT_COMMAND_RULES,
};
