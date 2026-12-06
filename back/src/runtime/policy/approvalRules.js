/**
 * Ask rules for the built-in AI path.
 *
 * The queue is a transport, not a policy engine: whether a call needs a human
 * is still a `decision: 'ask'` rule evaluated by policy/matcher.js. This module
 * is the only place that translates the legacy `settings.ai.safetyRules.mode`
 * into rules, so matching stays in one implementation.
 */
const { VERB, EFFECT, createAction } = require('./action');
const { matches } = require('./matcher');
const { DEFAULT_RULES } = require('./rules');
const { createPolicyEnv } = require('./check');

const DENY_ALWAYS = DEFAULT_RULES.filter(
  (rule) => rule.id === 'deny-files-write-outside-local' || rule.id === 'deny-session-attach-non-terminal',
);
const ALLOW_PRIVILEGE = DEFAULT_RULES.filter((rule) => rule.id === 'allow-privilege');

function buildApprovalRules(mode = 'auto') {
  if (mode === 'off') return DEFAULT_RULES;

  if (mode === 'always') {
    // Boundaries that even "always ask" may not cross: outside the local write
    // scope and non-terminal agent sessions.
    return [
      ...DENY_ALWAYS,
      {
        id: 'ask-everything',
        decision: 'ask',
        reason: 'Every agent action requires approval in this mode.',
        match: {},
      },
    ];
  }

  return [
    {
      id: 'ask-dangerous-command',
      decision: 'ask',
      reason: 'The command matches the dangerous-command rules.',
      match: { verb: VERB.EXEC, command: 'dangerous' },
    },
    ...DENY_ALWAYS,
    {
      id: 'ask-files-delete',
      decision: 'ask',
      reason: 'This action deletes files.',
      match: { effect: EFFECT.DESTRUCTIVE },
    },
    {
      id: 'ask-files-write',
      decision: 'ask',
      reason: 'This action modifies files.',
      match: { effect: EFFECT.WRITE },
    },
    {
      id: 'ask-session-attach',
      decision: 'ask',
      reason: 'This action opens a remote session.',
      match: { verb: VERB.SESSION_ATTACH },
    },
    {
      id: 'ask-session-send',
      decision: 'ask',
      reason: 'This action sends input to a session.',
      match: { verb: VERB.SESSION_SEND },
    },
    ...ALLOW_PRIVILEGE,
  ];
}

/**
 * Legacy matcher entry used by ApprovalManager's command-analysis API.
 * Returns true when the AI ask rules would prompt for this tool call.
 */
function requiresApproval(toolName, args, commandRules = null, log = null) {
  const mode = (commandRules && commandRules.mode) || 'auto';
  if (mode === 'off') return false;
  if (mode === 'always') return true;

  const action = createAction(toolName, args || {}, { caller: 'ai' });
  const env = createPolicyEnv({ commandRules, log });
  return buildApprovalRules(mode).some(
    (rule) => rule.decision === 'ask' && matches(rule.match, action, env),
  );
}

module.exports = { buildApprovalRules, requiresApproval };
