const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { auditToolCall, auditLogPath, scrubCommand, resolveTarget, MAX_BYTES } = require('./auditLog');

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

  it('rotates at 10MB', () => {
    const file = auditLogPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'x'.repeat(MAX_BYTES + 10));
    auditToolCall({ tool: 'local_execute', args: { command: 'echo' }, result: { ok: true, exitCode: 0 } });
    assert.ok(fs.existsSync(`${file}.1`));
    const current = fs.readFileSync(file, 'utf8').trim();
    assert.match(current, /local_execute/);
    assert.ok(Buffer.byteLength(current) < 1000);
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
