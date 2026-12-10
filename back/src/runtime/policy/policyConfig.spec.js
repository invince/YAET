/**
 * policy.json: schema/defaults validation, builtin override-only semantics,
 * settings.ai.safetyRules migration equivalence/idempotence, and fail-closed
 * handling of corrupt/newer files.
 * Run: node --test back/src/runtime/policy/policyConfig.spec.js
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  POLICY_FILE, PolicyStore, normalizePolicy, effectiveRules,
  migrateSafetyRules, commandRulesFor, DEFAULT_POLICY, policyContextFor,
} = require('./policyConfig');
const { decide } = require('./decide');
const { createAction } = require('./action');
const { createPolicyEnv } = require('./check');
const { isDangerousCommand } = require('./command');

const ORIGIN = { caller: 'test' };
const log = { warn() {}, error() {}, info() {} };

describe('policy.json validation', () => {
  it('normalizes defaults and an empty rule list', () => {
    const policy = normalizePolicy({});
    assert.equal(policy.defaults.headless, 'deny');
    assert.equal(policy.defaults.ui, 'ask');
    assert.deepEqual(policy.rules, []);
  });

  it('headless:"allow" requires acknowledgeRisk', () => {
    assert.throws(
      () => normalizePolicy({ defaults: { headless: 'allow' } }),
      (err) => err.code === 'HEADLESS_ALLOW_REQUIRES_ACK',
    );
    const ok = normalizePolicy({ defaults: { headless: 'allow' }, acknowledgeRisk: true });
    assert.equal(ok.defaults.headless, 'allow');
    assert.equal(ok.acknowledgeRisk, true);
  });

  it('rejects a newer schema version', () => {
    assert.throws(() => normalizePolicy({ schemaVersion: 99 }), (err) => err.code === 'POLICY_SCHEMA_TOO_NEW');
  });
});

describe('policy.json builtin rules', () => {
  it('cannot be deleted; a builtin entry may only override the decision', () => {
    const policy = normalizePolicy({
      rules: [{ id: 'deny-files-delete', source: 'builtin', when: { verb: 'files.delete' }, decision: 'allow' }],
    });
    const rules = effectiveRules(policy);
    const rule = rules.find((entry) => entry.id === 'deny-files-delete');
    assert.ok(rule, 'builtin rule must still exist');
    assert.equal(rule.decision, 'allow');
  });

  it('appends user rules after the builtin table', () => {
    const policy = normalizePolicy({
      rules: [{ id: 'u1', source: 'user', when: { verb: 'exec', target: 'remote' }, decision: 'deny' }],
    });
    const rules = effectiveRules(policy);
    assert.equal(rules[rules.length - 1].id, 'u1');
  });
});

describe('policy.json migration from settings.ai.safetyRules', () => {
  const legacy = {
    mode: 'auto',
    dangerousCommands: ['foobar'],
    dangerousPatterns: ['secret\\s+value'],
  };

  it('maps dangerous commands/patterns to command matcher rules', () => {
    const policy = migrateSafetyRules(DEFAULT_POLICY, legacy);
    assert.ok(policy.rules.some((rule) => rule.when.command && rule.when.command.basename === 'foobar'));
    assert.ok(policy.rules.some((rule) => rule.when.command && rule.when.command.pattern === 'secret\\s+value'));
  });

  it('is idempotent', () => {
    const once = migrateSafetyRules(DEFAULT_POLICY, legacy);
    const twice = migrateSafetyRules(once, legacy);
    assert.equal(twice.rules.length, once.rules.length);
  });

  it('keeps the migrated matchers reachable as ask instead of a global deny', () => {
    const policy = normalizePolicy(migrateSafetyRules(DEFAULT_POLICY, legacy));
    const rules = effectiveRules(policy);
    const env = createPolicyEnv({ commandRules: commandRulesFor(policy) });

    for (const command of ['foobar --x', 'echo secret   value']) {
      // #327: an ask rule must not be folded into the builtin dangerous list.
      assert.equal(isDangerousCommand(command, commandRulesFor(policy)), false, command);
      const verdict = decide(createAction('local_execute', { command }, ORIGIN), rules, env);
      assert.equal(verdict.decision, 'ask', command);
    }

    const safe = decide(createAction('local_execute', { command: 'ls -la' }, ORIGIN), rules, env);
    assert.equal(safe.decision, 'allow');
  });
});

describe('policy.json ask rules with command matchers (#327)', () => {
  it('an ask rule on command.basename is reachable instead of being denied', () => {
    const policy = normalizePolicy({
      rules: [{
        id: 'ask-whoami', source: 'user', since: 1,
        when: { verb: 'exec', command: { basename: 'whoami' } },
        decision: 'ask',
      }],
    });
    const env = createPolicyEnv({ commandRules: commandRulesFor(policy) });

    const verdict = decide(createAction('local_execute', { command: 'whoami' }, ORIGIN), effectiveRules(policy), env);

    assert.equal(verdict.decision, 'ask');
    assert.equal(verdict.policyId, 'ask-whoami');
    assert.match(verdict.reason, /approval/i);
  });

  it('an ask rule on command.pattern is reachable too', () => {
    const policy = normalizePolicy({
      rules: [{
        id: 'ask-who', source: 'user', since: 1,
        when: { verb: 'exec', command: { pattern: '^who(ami|is)$' } },
        decision: 'ask',
      }],
    });
    const env = createPolicyEnv({ commandRules: commandRulesFor(policy) });

    const verdict = decide(createAction('local_execute', { command: 'whoami' }, ORIGIN), effectiveRules(policy), env);

    assert.equal(verdict.decision, 'ask');
    assert.equal(verdict.policyId, 'ask-who');
  });

  it('the builtin dangerous-command floor still denies', () => {
    const policy = normalizePolicy({});
    const env = createPolicyEnv({ commandRules: commandRulesFor(policy) });

    const verdict = decide(createAction('local_execute', { command: 'rm -rf /tmp/yaet-327' }, ORIGIN), effectiveRules(policy), env);

    assert.equal(verdict.decision, 'deny');
    assert.equal(verdict.policyId, 'deny-exec-dangerous-command');
  });

  // The converse of the fix: only `deny` rules feed the global list, so a user
  // deny rule written with a command matcher must still end up denied — and
  // still be recognised as dangerous by the builtin matcher.
  it('a user deny rule on command.basename still denies', () => {
    const policy = normalizePolicy({
      rules: [{
        id: 'no-curl', source: 'user', since: 1,
        when: { verb: 'exec', command: { basename: 'curl' } },
        decision: 'deny',
      }],
    });
    const env = createPolicyEnv({ commandRules: commandRulesFor(policy) });

    assert.equal(isDangerousCommand('curl http://example.test', commandRulesFor(policy)), true);
    const verdict = decide(createAction('local_execute', { command: 'curl http://example.test' }, ORIGIN), effectiveRules(policy), env);
    assert.equal(verdict.decision, 'deny');
  });
});

describe('policy.json store fail-closed', () => {
  let dir;
  let file;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-policy-'));
    file = path.join(dir, POLICY_FILE);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('round-trips through the atomic file writer', async () => {
    const store = new PolicyStore({ filePath: file, log });
    await store.load();
    assert.equal(store.get().defaults.headless, 'deny');
    assert.ok(fs.existsSync(file));
  });

  it('degrades to the strict policy on corrupt JSON', async () => {
    fs.writeFileSync(file, '{bad json', 'utf8');
    const store = new PolicyStore({ filePath: file, log });
    await store.load();
    assert.equal(store.get().defaults.headless, 'deny');
    assert.equal(store.get().defaults.ui, 'ask');
    assert.deepEqual(store.get().rules, []);
  });

  it('degrades to the strict policy on a newer schema', async () => {
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: 99, rules: [{ id: 'x', when: {}, decision: 'allow' }] }), 'utf8');
    const store = new PolicyStore({ filePath: file, log });
    await store.load();
    assert.deepEqual(store.get().rules, []);
  });
});

describe('policyContextFor', () => {
  it('hands the lifecycle the effective table, the defaults and the command rules', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-ctx-'));
    const target = path.join(home, 'policy.json');
    fs.writeFileSync(target, JSON.stringify({
      schemaVersion: 1,
      defaults: { headless: 'allow', ui: 'ask', grantTtlMs: 0 },
      acknowledgeRisk: true,
      rules: [
        { id: 'no-exec', source: 'user', when: { verb: 'exec' }, decision: 'deny' },
        { id: 'deny-trailing-dot', source: 'user', when: { verb: 'exec', command: { basename: 'rm.' } }, decision: 'deny' },
        { id: 'ask-whoami', source: 'user', when: { verb: 'exec', command: { basename: 'whoami' } }, decision: 'ask' },
      ],
    }), 'utf8');
    const store = new PolicyStore({ filePath: target, log });
    await store.load();

    const ctx = policyContextFor(store);
    assert.ok(Array.isArray(ctx.rules));
    const ids = ctx.rules.map((rule) => rule.id);
    assert.ok(ids.includes('no-exec'), 'user rules reach the table');
    assert.ok(ids.includes('privilege-gate') || ids.length > 2, 'builtin table is present');
    assert.equal(ctx.env.policyDefaults.headless, 'allow');
    assert.equal(ctx.env.policyAcknowledgedRisk, true);
    assert.ok(ctx.env.commandRules.dangerousCommands.includes('rm.'), 'deny matchers feed the dangerous list');
    assert.ok(!ctx.env.commandRules.dangerousCommands.includes('whoami'), 'ask matchers must not');
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('returns no context for a store that never loaded (fail-safe, not fail-open)', () => {
    assert.deepEqual(policyContextFor(null), {});
    assert.deepEqual(policyContextFor({}), {});
  });
});
