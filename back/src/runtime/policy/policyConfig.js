/**
 * Declarative policy configuration (`~/.yaet/policy.json`, Phase D #278).
 *
 * Independent from settings.json on purpose: the renderer rewrites settings
 * wholesale, and security rules must not ride on UI state. The file is plain
 * JSON with a schemaVersion and is written through runtime/ops/config.js.
 *
 * Builtin rules are the factory floor. A file entry with source "builtin" may
 * only override that rule's decision; it cannot delete the rule. User rules are
 * appended after the builtin table.
 */
const fs = require('node:fs');
const path = require('node:path');
const { getAppConfigPath } = require('../services/envConfig');
const {
  readSchemaVersion,
  load: loadConfig,
  save: saveConfig,
} = require('../ops/config');
const { DEFAULT_RULES } = require('./rules');
const { DEFAULT_COMMAND_RULES, sanitizeCommandRules } = require('./command');

const POLICY_FILE = 'policy.json';
const POLICY_SCHEMA_VERSION = 1;

const DEFAULT_POLICY = Object.freeze({
  schemaVersion: POLICY_SCHEMA_VERSION,
  defaults: Object.freeze({
    headless: 'deny',
    ui: 'ask',
    grantTtlMs: 10 * 60 * 1000,
    auditRetentionDays: 14,
  }),
  acknowledgeRisk: false,
  rules: Object.freeze([]),
});

class PolicyConfigError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'PolicyConfigError';
    this.code = code;
  }
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function normalizeDefaults(raw = {}) {
  const base = DEFAULT_POLICY.defaults;
  const defaults = {
    headless: raw.headless === 'allow' ? 'allow' : (raw.headless === 'deny' ? 'deny' : base.headless),
    ui: raw.ui === 'allow' ? 'allow' : (raw.ui === 'ask' ? 'ask' : base.ui),
    grantTtlMs: Number.isFinite(Number(raw.grantTtlMs)) && Number(raw.grantTtlMs) >= 0
      ? Number(raw.grantTtlMs) : base.grantTtlMs,
    auditRetentionDays: Number.isFinite(Number(raw.auditRetentionDays)) && Number(raw.auditRetentionDays) >= 0
      ? Number(raw.auditRetentionDays) : base.auditRetentionDays,
  };
  return defaults;
}

function normalizeRule(raw, index) {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !raw.id) {
    throw new PolicyConfigError(`policy rule ${index} needs a string id`, 'POLICY_RULE_INVALID');
  }
  const source = raw.source === 'builtin' || raw.source === 'grant' ? raw.source : 'user';
  const decision = raw.decision === 'allow' || raw.decision === 'ask' ? raw.decision : 'deny';
  const when = raw.when && typeof raw.when === 'object' ? raw.when : {};
  return {
    id: raw.id,
    source,
    since: Number.isFinite(Number(raw.since)) ? Number(raw.since) : 1,
    when,
    decision,
    reason: typeof raw.reason === 'string' ? raw.reason : undefined,
  };
}

/**
 * Validate + normalize a policy file. Throws for a newer schema or for
 * headless:"allow" without acknowledgeRisk (an explicit guardrail switch).
 */
function normalizePolicy(raw) {
  if (raw != null && typeof raw !== 'object') {
    throw new PolicyConfigError('policy.json must be an object', 'POLICY_INVALID');
  }
  const data = raw || {};
  const version = readSchemaVersion(data) || POLICY_SCHEMA_VERSION;
  if (version > POLICY_SCHEMA_VERSION) {
    throw new PolicyConfigError(
      `policy.json schemaVersion ${version} is newer than ${POLICY_SCHEMA_VERSION}`,
      'POLICY_SCHEMA_TOO_NEW',
    );
  }
  const defaults = normalizeDefaults(data.defaults);
  const acknowledgeRisk = data.acknowledgeRisk === true;
  if (defaults.headless === 'allow' && !acknowledgeRisk) {
    throw new PolicyConfigError(
      'policy.json sets defaults.headless="allow"; set acknowledgeRisk=true to confirm you are disabling the headless guardrail',
      'HEADLESS_ALLOW_REQUIRES_ACK',
    );
  }
  const rules = Array.isArray(data.rules) ? data.rules.map(normalizeRule) : [];
  return { schemaVersion: POLICY_SCHEMA_VERSION, defaults, acknowledgeRisk, rules };
}

function strictPolicy() {
  const policy = clone(DEFAULT_POLICY);
  policy.schemaVersion = POLICY_SCHEMA_VERSION;
  return policy;
}

function engineRule(rule) {
  const reason = rule.decision === 'deny'
    ? 'Denied by policy.'
    : rule.decision === 'ask' ? 'Requires approval.' : 'Allowed by policy.';
  return {
    id: rule.id,
    source: rule.source,
    decision: rule.decision,
    reason: rule.reason || reason,
    match: rule.when || {},
  };
}

/**
 * Builtin table first (with decision overrides), then user rules.
 * A builtin deny therefore stays a floor; a user rule can still tighten or
 * add new matchers after it.
 */
function effectiveRules(policy) {
  const p = policy || DEFAULT_POLICY;
  const overrides = new Map(
    (p.rules || []).filter((rule) => rule.source === 'builtin').map((rule) => [rule.id, rule.decision]),
  );
  const builtin = DEFAULT_RULES.map((rule) => ({
    ...engineRule({ ...rule, source: 'builtin', when: rule.match }),
    decision: overrides.get(rule.id) || rule.decision,
  }));
  const user = (p.rules || []).filter((rule) => rule.source === 'user').map(engineRule);
  return [...builtin, ...user];
}

/** Legacy settings.ai.safetyRules arrays -> command matcher user rules. */
function migrateSafetyRules(policy, safetyRules) {
  const next = clone(policy || DEFAULT_POLICY);
  next.rules = Array.isArray(next.rules) ? next.rules : [];
  if (!safetyRules || typeof safetyRules !== 'object') return next;

  const commands = Array.isArray(safetyRules.dangerousCommands) ? safetyRules.dangerousCommands : [];
  const patterns = Array.isArray(safetyRules.dangerousPatterns) ? safetyRules.dangerousPatterns : [];
  const existing = new Set(next.rules.map((rule) => rule.id));

  for (const command of commands) {
    if (typeof command !== 'string' || !command) continue;
    const id = `migrated-command-${command.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    if (existing.has(id)) continue;
    next.rules.push({
      id,
      source: 'user',
      since: 1,
      when: { verb: 'exec', command: { basename: command } },
      decision: 'ask',
    });
    existing.add(id);
  }
  patterns.forEach((pattern, index) => {
    if (typeof pattern !== 'string' || !pattern) return;
    const id = `migrated-pattern-${index}`;
    if (existing.has(id)) return;
    next.rules.push({
      id,
      source: 'user',
      since: 1,
      when: { verb: 'exec', command: { pattern } },
      decision: 'ask',
    });
    existing.add(id);
  });
  return next;
}

/**
 * Command rules for the legacy `command: 'dangerous'` matcher.
 *
 * Only `deny` rules may feed the global dangerous list. The list exists for the
 * builtin `deny-exec-dangerous-command`, which sorts before user rules; folding
 * an `ask` rule into it made that rule unreachable (the deny always won). An
 * `ask` says the opposite of "dangerous for everyone", so it is matched by
 * `matcher.js` per-rule instead.
 */
function commandRulesFor(policy) {
  const rules = (policy && policy.rules) || [];
  const dangerousCommands = [];
  const dangerousPatterns = [];
  for (const rule of rules) {
    if (!rule || rule.decision !== 'deny') continue;
    const command = rule.when && rule.when.command;
    if (!command || typeof command !== 'object') continue;
    if (typeof command.basename === 'string') dangerousCommands.push(command.basename);
    if (typeof command.pattern === 'string') dangerousPatterns.push(command.pattern);
  }
  return sanitizeCommandRules({
    ...DEFAULT_COMMAND_RULES,
    dangerousCommands: [...DEFAULT_COMMAND_RULES.dangerousCommands, ...dangerousCommands],
    dangerousPatterns: [...DEFAULT_COMMAND_RULES.dangerousPatterns, ...dangerousPatterns],
  });
}

class PolicyStore {
  constructor({ configService, filePath, log, now = Date.now } = {}) {
    this.configService = configService || null;
    this.filePath = filePath || path.join(getAppConfigPath(), POLICY_FILE);
    this.log = log || console;
    this.now = now;
    this.policy = strictPolicy();
  }

  /**
   * Load the file. A corrupt/newer file degrades to the strict builtin policy;
   * headless:"allow" without acknowledgeRisk throws (startup must fail).
   */
  async load({ safetyRules } = {}) {
    let raw;
    try {
      raw = await this._read();
    } catch (err) {
      this.log.error?.(`Policy: ignoring unreadable ${POLICY_FILE}: ${err.message}`);
      this.policy = strictPolicy();
      return this.policy;
    }
    let policy = raw == null ? strictPolicy() : raw;
    if (safetyRules) policy = migrateSafetyRules(policy, safetyRules);
    try {
      this.policy = normalizePolicy(policy);
    } catch (err) {
      if (err.code === 'HEADLESS_ALLOW_REQUIRES_ACK') throw err;
      this.log.error?.(`Policy: ${err.message}; falling back to the strict builtin policy`);
      this.policy = strictPolicy();
      return this.policy;
    }
    // Materialising the file is a convenience, not a requirement: a read-only
    // home must still boot on the builtin table.
    if (raw == null || safetyRules) {
      await this.save().catch((err) => this.log.warn?.(`Policy: could not write ${POLICY_FILE}: ${err.message}`));
    }
    return this.policy;
  }

  async save(policy = this.policy) {
    const data = normalizePolicy(policy);
    this.policy = data;
    if (this.configService) return saveConfig(this.configService, POLICY_FILE, data);
    await fs.promises.mkdir(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    await fs.promises.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
    await fs.promises.rename(tmp, this.filePath);
    return true;
  }

  async reload(options) {
    return this.load(options);
  }

  get() {
    return this.policy;
  }

  getDefaults() {
    return this.policy.defaults;
  }

  getEffectiveRules() {
    return effectiveRules(this.policy);
  }

  getCommandRules() {
    return commandRulesFor(this.policy);
  }

  async _read() {
    if (this.configService) return loadConfig(this.configService, POLICY_FILE);
    if (!fs.existsSync(this.filePath)) return undefined;
    return JSON.parse(await fs.promises.readFile(this.filePath, 'utf8'));
  }
}

/**
 * Execution-lifecycle context for a loaded store: the effective rule table plus
 * the defaults the agent runner needs (`headless`, `ui`) and the command matcher
 * rules. Adapters that do not build a context keep the builtin table, so an
 * unreadable policy file can only make policy *stricter*, never absent.
 */
function policyContextFor(store) {
  if (!store || typeof store.getEffectiveRules !== 'function') return {};
  const policy = typeof store.get === 'function' ? store.get() : null;
  return {
    rules: store.getEffectiveRules(),
    env: {
      policyDefaults: policy ? policy.defaults : null,
      policyAcknowledgedRisk: !!(policy && policy.acknowledgeRisk === true),
      commandRules: typeof store.getCommandRules === 'function' ? store.getCommandRules() : undefined,
    },
  };
}

module.exports = {
  policyContextFor,
  POLICY_FILE,
  POLICY_SCHEMA_VERSION,
  DEFAULT_POLICY,
  PolicyConfigError,
  PolicyStore,
  normalizePolicy,
  effectiveRules,
  migrateSafetyRules,
  commandRulesFor,
  strictPolicy,
};
