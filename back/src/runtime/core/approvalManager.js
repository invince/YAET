/**
 * Command-rule sources for the execution policy.
 *
 * This used to be the interactive approval implementation (pending Map, 60s
 * timer, IPC broadcast). Those moved to runtime/policy/approvalQueue.js. What
 * remains is the settings-facing bridge: it sanitizes `settings.ai.safetyRules`
 * into command rules and asks policy/matcher.js whether a call would prompt.
 */
const {
  DEFAULT_DANGEROUS_COMMANDS,
  DEFAULT_DANGEROUS_PATTERNS,
  DEFAULT_COMMAND_RULES,
  sanitizeCommandRules,
} = require('../policy/command');
const { requiresApproval } = require('../policy/approvalRules');

class ApprovalManager {
  constructor(log, getSettings) {
    this.log = log;
    this.getSettings = getSettings;
  }

  getRules() {
    const fromSettings = this.getSettings?.()?.ai?.safetyRules;
    const raw = fromSettings || DEFAULT_COMMAND_RULES;
    return sanitizeCommandRules(raw, this.log);
  }

  // Kept for the old spec/API shape: the actual decision is made by policy.
  _getRules() {
    return this.getRules();
  }

  isDangerous(toolName, args, rules = this.getRules()) {
    return requiresApproval(toolName, args || {}, rules, this.log);
  }

  _isDangerous(toolName, args, rules = this.getRules()) {
    return this.isDangerous(toolName, args, rules);
  }
}

module.exports = {
  ApprovalManager,
  DEFAULT_DANGEROUS_COMMANDS,
  DEFAULT_DANGEROUS_PATTERNS,
};
