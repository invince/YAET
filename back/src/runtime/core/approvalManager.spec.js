/**
 * ApprovalManager: mode handling, dangerous-command analysis, rule sanitizing,
 * pending-request lifecycle and timeout.
 * Run: node --test back/src/runtime/core/approvalManager.spec.js
 */
const { describe, it, mock } = require('node:test');
const assert = require('node:assert/strict');

const { ApprovalManager } = require('./approvalManager');

function fakeLog() {
  const calls = [];
  return {
    calls,
    info: (...a) => calls.push(['info', ...a]),
    warn: (...a) => calls.push(['warn', ...a]),
    error: (...a) => calls.push(['error', ...a]),
  };
}

function manager(rules) {
  return new ApprovalManager(fakeLog(), () => (rules === undefined ? undefined : { ai: { safetyRules: rules } }));
}

function dangerous(rules, tool, args) {
  const am = manager(rules);
  return am._isDangerous(tool, args, am._getRules());
}

describe('ApprovalManager modes', () => {
  it('off approves everything without broadcasting', async () => {
    const am = manager({ mode: 'off' });
    let broadcast = 0;
    am.setBroadcast(() => { broadcast++; });
    assert.deepEqual(await am.request('ssh_execute', { command: 'rm -rf /' }), { approved: true });
    assert.equal(broadcast, 0);
    assert.equal(am.getPendingCount(), 0);
  });

  it('auto approves a safe command immediately', async () => {
    const am = manager({ mode: 'auto' });
    assert.deepEqual(await am.request('ssh_execute', { command: 'ls -la' }), { approved: true });
  });

  it('auto gates a dangerous command and resolves it', async () => {
    const am = manager({ mode: 'auto', dangerousCommands: ['rm'], dangerousPatterns: [] });
    let captured;
    am.setBroadcast((id, tool, args) => { captured = { id, tool, args }; });

    const p = am.request('ssh_execute', { command: 'rm -rf /' });
    assert.equal(am.getPendingCount(), 1);
    assert.equal(captured.tool, 'ssh_execute');
    assert.equal(captured.args.command, 'rm -rf /');

    am.resolve(captured.id, false);
    assert.deepEqual(await p, { approved: false, reason: 'Rejected by user' });
    assert.equal(am.getPendingCount(), 0);
  });

  it('always gates even safe commands', async () => {
    const am = manager({ mode: 'always' });
    let captured;
    am.setBroadcast((id) => { captured = id; });
    const p = am.request('ssh_execute', { command: 'ls' });
    assert.equal(am.getPendingCount(), 1);
    am.resolve(captured, true);
    assert.deepEqual(await p, { approved: true, reason: null });
  });

  it('times out after 60s', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const am = manager({ mode: 'auto', dangerousCommands: ['rm'], dangerousPatterns: [] });
      am.setBroadcast(() => {});
      const p = am.request('ssh_execute', { command: 'rm x' });
      assert.equal(am.getPendingCount(), 1);
      mock.timers.tick(60000);
      assert.deepEqual(await p, { approved: false, reason: 'Approval timeout (60s)' });
      assert.equal(am.getPendingCount(), 0);
    } finally {
      mock.timers.reset();
    }
  });

  it('ignores resolving an unknown request', () => {
    const am = manager({ mode: 'auto' });
    assert.doesNotThrow(() => am.resolve('req_missing', true));
  });
});

describe('ApprovalManager dangerous detection', () => {
  it('uses defaults when no settings are present', () => {
    assert.equal(dangerous(undefined, 'ssh_execute', { command: 'rm -rf /' }), true);
    assert.equal(dangerous(undefined, 'ssh_execute', { command: 'ls -la' }), false);
  });

  it('matches dangerous commands by basename', () => {
    const rules = { mode: 'auto', dangerousCommands: ['rm'], dangerousPatterns: [] };
    assert.equal(dangerous(rules, 'ssh_execute', { command: 'rm x' }), true);
    assert.equal(dangerous(rules, 'ssh_execute', { command: '/bin/rm x' }), true);
  });

  it('skips sudo and wrapper prefixes', () => {
    const rules = { mode: 'auto', dangerousCommands: ['rm', 'kill'], dangerousPatterns: [] };
    assert.equal(dangerous(rules, 'ssh_execute', { command: 'sudo rm x' }), true);
    assert.equal(dangerous(rules, 'ssh_execute', { command: 'nohup kill 1' }), true);
  });

  it('skips env assignments before the command', () => {
    const rules = { mode: 'auto', dangerousCommands: ['rm'], dangerousPatterns: [] };
    assert.equal(dangerous(rules, 'ssh_execute', { command: 'FOO=1 rm x' }), true);
  });

  it('judges compound shell lines per segment', () => {
    const rules = { mode: 'auto', dangerousCommands: ['rm'], dangerousPatterns: [] };
    assert.equal(dangerous(rules, 'ssh_execute', { command: 'echo hi; rm x' }), true);
    assert.equal(dangerous(rules, 'ssh_execute', { command: 'echo hi && rm x' }), true);
  });

  it('normalizes full-width spaces', () => {
    const rules = { mode: 'auto', dangerousCommands: ['rm'], dangerousPatterns: [] };
    assert.equal(dangerous(rules, 'ssh_execute', { command: 'rm\u3000-rf /' }), true);
  });

  it('gates file-mutating tools even without a command string', () => {
    const rules = { mode: 'auto', dangerousCommands: [], dangerousPatterns: [] };
    assert.equal(dangerous(rules, 'session_attach', {}), true);
    assert.equal(dangerous(rules, 'session_send', {}), false, 'session_send is gated by its input, not the name');
    assert.equal(dangerous(rules, 'scp_delete_files', {}), true);
    assert.equal(dangerous(rules, 'scp_write_file', {}), true);
    assert.equal(dangerous(rules, 'ssh_execute', {}), false);
  });

  it('applies dangerous patterns', () => {
    const rules = { mode: 'auto', dangerousCommands: [], dangerousPatterns: ['chmod\\s+777'] };
    assert.equal(dangerous(rules, 'ssh_execute', { command: 'chmod 777 /etc/passwd' }), true);
    assert.equal(dangerous(rules, 'ssh_execute', { command: 'ls' }), false);
  });
});

describe('ApprovalManager rule sanitizing', () => {
  it('drops invalid regex patterns instead of throwing', () => {
    const log = fakeLog();
    const am = new ApprovalManager(log, () => ({ ai: { safetyRules: { mode: 'auto', dangerousPatterns: ['['] } } }));
    const rules = am._getRules();
    assert.equal(rules._compiled.length, 0);
    assert.ok(log.calls.some(([level]) => level === 'warn'));
  });

  it('drops nested-quantifier patterns', () => {
    const log = fakeLog();
    const am = new ApprovalManager(log, () => ({ ai: { safetyRules: { mode: 'auto', dangerousPatterns: ['(a+)+'] } } }));
    assert.equal(am._getRules()._compiled.length, 0);
    assert.ok(log.calls.some(([level, msg]) => level === 'warn' && /nested-quantifier/.test(msg)));
  });

  it('drops over-long patterns', () => {
    const log = fakeLog();
    const long = 'a'.repeat(201);
    const am = new ApprovalManager(log, () => ({ ai: { safetyRules: { mode: 'auto', dangerousPatterns: [long] } } }));
    assert.equal(am._getRules()._compiled.length, 0);
    assert.ok(log.calls.some(([level, msg]) => level === 'warn' && /over-long/.test(msg)));
  });

  it('caps the number of patterns', () => {
    const log = fakeLog();
    const many = Array.from({ length: 51 }, () => 'a');
    const am = new ApprovalManager(log, () => ({ ai: { safetyRules: { mode: 'auto', dangerousPatterns: many } } }));
    const rules = am._getRules();
    assert.equal(rules.dangerousPatterns.length, 50);
    assert.equal(rules._compiled.length, 50);
    assert.ok(log.calls.some(([level, msg]) => level === 'warn' && /too many/.test(msg)));
  });

  it('compiles valid patterns once', () => {
    const am = manager({ mode: 'auto', dangerousCommands: [], dangerousPatterns: ['^rm\\s'] });
    assert.equal(am._getRules()._compiled.length, 1);
  });
});
