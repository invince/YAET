const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  auditToolCall, auditLogPath, scrubCommand, resolveTarget,
  recordIngress, recordDecision, recordResult, recordCapabilityDeny, cleanupOldLogs, MAX_ARGS_BYTES,
} = require('./auditLog');

describe('auditLog', () => {
  let tmp;
  let prevLog;
  let prevDisable;
  let prevHome;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-audit-'));
    prevLog = process.env.YAET_AUDIT_LOG_PATH;
    prevDisable = process.env.YAET_AUDIT_LOG_DISABLE;
    prevHome = process.env.YAET_HOME;
    process.env.YAET_AUDIT_LOG_PATH = path.join(tmp, 'audit.log');
    delete process.env.YAET_AUDIT_LOG_DISABLE;
    process.env.YAET_HOME = tmp;
  });

  afterEach(() => {
    if (prevLog === undefined) delete process.env.YAET_AUDIT_LOG_PATH; else process.env.YAET_AUDIT_LOG_PATH = prevLog;
    if (prevDisable === undefined) delete process.env.YAET_AUDIT_LOG_DISABLE; else process.env.YAET_AUDIT_LOG_DISABLE = prevDisable;
    if (prevHome === undefined) delete process.env.YAET_HOME; else process.env.YAET_HOME = prevHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('writes required fields for exec result', () => {
    auditToolCall({
      tool: 'local_execute',
      args: { command: 'echo hi' },
      result: { ok: true, exitCode: 0, stdout: 'hi', stderr: '' },
    });
    const lines = fs.readFileSync(auditLogPath(), 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    const entry = JSON.parse(lines[0]);
    assert.equal(entry.tool, 'local_execute');
    assert.equal(entry.target, 'local');
    assert.equal(entry.command, 'echo hi');
    assert.equal(entry.exitCode, 0);
    assert.equal(entry.ok, true);
    assert.ok(entry.ts);
  });

  it('logs thrown errors as ok:false', () => {
    auditToolCall({
      tool: 'ssh_execute',
      args: { profileId: 'p1', command: 'uptime' },
      error: Object.assign(new Error('boom'), { code: 'X' }),
    });
    const entry = JSON.parse(fs.readFileSync(auditLogPath(), 'utf8').trim());
    assert.equal(entry.ok, false);
    assert.equal(entry.exitCode, null);
    assert.equal(entry.target, 'p1');
  });

  it('scrubs inline credentials in commands', () => {
    const scrubbed = scrubCommand('curl https://user:pass@example.com -H token=abc123');
    assert.doesNotMatch(scrubbed, /pass/);
    assert.doesNotMatch(scrubbed, /abc123/);
    assert.match(scrubbed, /\[REDACTED\]/);
  });

  it('scrubs space-separated credential flags', () => {
    const scrubbed = scrubCommand(
      "sshpass -p 's3cret' ssh u@h; tool --password hunter2 --passphrase \"x y\" --token=abc",
    );
    assert.doesNotMatch(scrubbed, /s3cret/);
    assert.doesNotMatch(scrubbed, /hunter2/);
    assert.doesNotMatch(scrubbed, /x y/);
    assert.doesNotMatch(scrubbed, /abc/);
    assert.match(scrubbed, /\[REDACTED\]/);
  });

  it('does not log sensitive arg keys', () => {
    auditToolCall({
      tool: 'ssh_execute',
      args: { host: '1.2.3.4', username: 'u', password: 'SECRET', privateKey: 'KEY', command: 'id' },
      result: { ok: true, exitCode: 0 },
    });
    const raw = fs.readFileSync(auditLogPath(), 'utf8');
    assert.doesNotMatch(raw, /SECRET/);
    assert.doesNotMatch(raw, /KEY/);
    assert.match(raw, /1\.2\.3\.4/);
  });

  it('names the file by day and prunes files older than the retention window', () => {
    const prevDir = process.env.YAET_AUDIT_LOG_DIR;
    const prevPath = process.env.YAET_AUDIT_LOG_PATH;
    process.env.YAET_AUDIT_LOG_DIR = tmp;
    delete process.env.YAET_AUDIT_LOG_PATH;
    try {
      for (const day of ['2026-11-21', '2026-11-22', '2026-12-05']) {
        fs.writeFileSync(path.join(tmp, `audit-${day}.log`), '{}\n');
      }
      fs.writeFileSync(path.join(tmp, 'unrelated.log'), 'keep\n');
      const now = new Date(2026, 11, 6);
      assert.equal(auditLogPath(now), path.join(tmp, 'audit-2026-12-06.log'));
      cleanupOldLogs(tmp, 14, now);
      assert.ok(!fs.existsSync(path.join(tmp, 'audit-2026-11-21.log')));
      assert.ok(!fs.existsSync(path.join(tmp, 'audit-2026-11-22.log')));
      assert.ok(fs.existsSync(path.join(tmp, 'audit-2026-12-05.log')));
      assert.ok(fs.existsSync(path.join(tmp, 'unrelated.log')));
    } finally {
      if (prevDir === undefined) delete process.env.YAET_AUDIT_LOG_DIR; else process.env.YAET_AUDIT_LOG_DIR = prevDir;
      if (prevPath !== undefined) process.env.YAET_AUDIT_LOG_PATH = prevPath;
    }
  });

  it('writes an ingress/decision/result chain sharing one requestId', () => {
    recordIngress({
      requestId: 'req_1', caller: 'mcp', agent: 'hermes', tool: 'ssh_execute',
      args: { profileName: 'web', command: 'rm -rf /tmp/x', password: 'SECRET' },
    });
    recordDecision({
      requestId: 'req_1', caller: 'mcp', tool: 'ssh_execute',
      decision: 'deny', policyId: 'deny-exec-dangerous-command', reason: 'dangerous',
    });
    recordResult({ requestId: 'req_1', caller: 'mcp', tool: 'ssh_execute', ok: false, exitCode: 1, durationMs: 42 });

    const raw = fs.readFileSync(auditLogPath(), 'utf8');
    assert.doesNotMatch(raw, /SECRET/);
    const entries = raw.trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(entries.map((e) => e.phase), ['ingress', 'decision', 'result']);
    for (const e of entries) assert.equal(e.requestId, 'req_1');
    assert.equal(entries[0].args.password, '[REDACTED]');
    assert.equal(entries[1].policyId, 'deny-exec-dangerous-command');
    assert.equal(entries[2].durationMs, 42);
  });

  it('records a capability deny as one decision line keyed by plugin', () => {
    recordCapabilityDeny({
      pluginId: 'evil-plugin', surface: 'channel', name: 'handle:masterkey.match',
      code: 'PLUGIN_CHANNEL_FORBIDDEN', message: 'may not use',
    });
    const entry = JSON.parse(fs.readFileSync(auditLogPath(), 'utf8').trim());
    assert.equal(entry.phase, 'decision');
    assert.equal(entry.caller, 'plugin:evil-plugin');
    assert.equal(entry.tool, 'plugin:evil-plugin');
    assert.equal(entry.decision, 'deny');
    assert.equal(entry.policyId, 'PLUGIN_CHANNEL_FORBIDDEN');
    assert.equal(entry.verb, 'channel');
    assert.equal(entry.target, 'evil-plugin');
    assert.equal(entry.args.name, 'handle:masterkey.match');
  });

  it('records three linked phases for an allow and only two for a deny', async () => {
    const { agentExecution } = require('../execution');
    const { normalizeAction } = require('../execution/action');
    const { createContext } = require('../execution/context');

    const run = (tool, args, execute) => agentExecution.run({
      action: normalizeAction({ tool, args }),
      context: { ...createContext({ source: 'test' }), args },
      execute,
    });

    await run('local_execute', { command: 'ls' }, async () => ({ ok: true, exitCode: 0 }));
    const denied = await run('scp_delete_file', { path: '/tmp/x' }, async () => ({ ok: true }));
    assert.equal(denied.code, 'POLICY_DENIED');

    const entries = fs.readFileSync(auditLogPath(), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const allow = entries.filter((e) => e.tool === 'local_execute');
    assert.deepEqual(allow.map((e) => e.phase), ['ingress', 'decision', 'result']);
    assert.equal(new Set(allow.map((e) => e.requestId)).size, 1);

    const deny = entries.filter((e) => e.tool === 'scp_delete_file');
    assert.deepEqual(deny.map((e) => e.phase), ['ingress', 'decision']);
    assert.equal(deny[1].decision, 'deny');
    assert.equal(deny[1].policyId, 'deny-files-delete');
    assert.equal(deny[0].requestId, deny[1].requestId);
  });

  it('truncates oversized ingress args at 8 KiB and records the original size', () => {
    recordIngress({
      requestId: 'req_big', caller: 'ai', tool: 'scp_write_file',
      args: { content: 'x'.repeat(64 * 1024) },
    });
    const entry = JSON.parse(fs.readFileSync(auditLogPath(), 'utf8').trim());
    assert.equal(entry.argsTruncated, true);
    assert.ok(entry.argsBytes > MAX_ARGS_BYTES);
    assert.ok(String(entry.args).length <= MAX_ARGS_BYTES);
  });

  it('respects disable env', () => {
    process.env.YAET_AUDIT_LOG_DISABLE = '1';
    auditToolCall({ tool: 'local_execute', args: { command: 'echo' }, result: { ok: true, exitCode: 0 } });
    assert.ok(!fs.existsSync(auditLogPath()));
  });

  it('resolveTarget prefers profile then host then path', () => {
    assert.equal(resolveTarget({ profileId: 'p1', host: 'h' }), 'p1@h');
    assert.equal(resolveTarget({ host: 'h', port: 22 }), 'h:22');
    assert.equal(resolveTarget({ remotePath: '/tmp/x' }), '/tmp/x');
    assert.equal(resolveTarget({}), 'local');
  });
});
