const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runAuditedCommand } = require('./cli');

function lines(file) {
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

describe('execution entry: cli', () => {
  let tmp;
  let prevLog;
  let prevDisable;
  let prevHome;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-cli-audit-'));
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

  it('writes ingress + result for a CLI command, caller=cli', async () => {
    const code = await runAuditedCommand('known-hosts', ['pin', 'dgx'], async () => 0);

    const entries = lines(process.env.YAET_AUDIT_LOG_PATH);
    const ingress = entries.find((e) => e.phase === 'ingress');
    const result = entries.find((e) => e.phase === 'result');
    assert.equal(code, 0);
    assert.equal(ingress.caller, 'cli');
    assert.equal(ingress.tool, 'cli:known-hosts');
    assert.deepEqual(ingress.args, ['pin', 'dgx']);
    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 0);
    assert.equal(result.requestId, ingress.requestId);
  });

  it('records a failing command with its exit code and rethrows', async () => {
    const boom = new Error('nope');
    boom.exitCode = 2;
    await assert.rejects(() => runAuditedCommand('upgrade', ['--check'], async () => { throw boom; }), /nope/);

    const result = lines(process.env.YAET_AUDIT_LOG_PATH).find((e) => e.phase === 'result');
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 2);
  });

  it('refuses a privilege command when the audit log cannot be written', async () => {
    let ran = false;
    const blocker = path.join(tmp, 'blocker');
    fs.writeFileSync(blocker, 'x');
    process.env.YAET_AUDIT_LOG_PATH = path.join(blocker, 'nested', 'audit.log');

    await assert.rejects(
      () => runAuditedCommand('masterkey', ['set'], async () => { ran = true; }),
      (err) => err.code === 'AUDIT_UNAVAILABLE' && err.exitCode === 78
    );
    assert.equal(ran, false);
  });

  it('closes the record when the command exits the process itself', () => {
    const { spawnSync } = require('node:child_process');
    const logFile = path.join(tmp, 'exit.log');
    const script = `
      process.env.YAET_AUDIT_LOG_PATH = ${JSON.stringify(logFile)};
      const { runAuditedCommand } = require(${JSON.stringify(require.resolve('./cli'))});
      runAuditedCommand('doctor', [], async () => { process.exit(1); });
    `;
    const child = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
    assert.equal(child.status, 1);

    const entries = lines(logFile);
    assert.equal(entries.length, 2);
    const result = entries.find((e) => e.phase === 'result');
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 1);
    assert.equal(result.errorCode, 'EXIT_1');
  });

  it('still runs a non-privilege command when the audit log cannot be written', async () => {
    const blocker = path.join(tmp, 'blocker');
    fs.writeFileSync(blocker, 'x');
    process.env.YAET_AUDIT_LOG_PATH = path.join(blocker, 'nested', 'audit.log');

    const code = await runAuditedCommand('doctor', [], async () => 0);
    assert.equal(code, 0);
  });
});
