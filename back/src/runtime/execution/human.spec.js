/**
 * HumanExecution lifecycle: ingress -> result, no decision, no policy, no
 * approval. Privilege actions fail closed on an unwritable audit trail.
 * Run: node --test back/src/runtime/execution/human.spec.js
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { humanExecution } = require('./index');
const { normalizeAction } = require('./action');
const { createContext } = require('./context');

let tmpDir;
let prevPath;
let prevDisable;
let prevDir;

function readEntries() {
  const file = process.env.YAET_AUDIT_LOG_PATH;
  if (!file || !fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

function humanContext(source, args) {
  const context = createContext({ source, actor: { kind: 'user', id: 'user-1' } });
  context.args = args;
  return context;
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-exec-human-'));
  prevPath = process.env.YAET_AUDIT_LOG_PATH;
  prevDisable = process.env.YAET_AUDIT_LOG_DISABLE;
  prevDir = process.env.YAET_AUDIT_LOG_DIR;
  delete process.env.YAET_AUDIT_LOG_DISABLE;
  delete process.env.YAET_AUDIT_LOG_DIR;
  process.env.YAET_AUDIT_LOG_PATH = path.join(tmpDir, 'audit.log');
});

afterEach(() => {
  if (prevPath === undefined) delete process.env.YAET_AUDIT_LOG_PATH; else process.env.YAET_AUDIT_LOG_PATH = prevPath;
  if (prevDisable === undefined) delete process.env.YAET_AUDIT_LOG_DISABLE; else process.env.YAET_AUDIT_LOG_DISABLE = prevDisable;
  if (prevDir === undefined) delete process.env.YAET_AUDIT_LOG_DIR; else process.env.YAET_AUDIT_LOG_DIR = prevDir;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('execution: HumanExecution', () => {
  it('success writes ingress + result with no decision', async () => {
    const action = normalizeAction({ tool: 'local_execute', args: { command: 'ls' } });
    const context = humanContext('ipc', { command: 'ls' });
    const res = await humanExecution.run({ action, args: context.args, context, execute: async () => ({ ok: true }) });
    assert.deepEqual(res, { ok: true });
    assert.deepEqual(readEntries().map((e) => e.phase), ['ingress', 'result']);
  });

  it('rethrows execute errors after writing a failed result', async () => {
    const action = normalizeAction({ tool: 'local_execute', args: { command: 'ls' } });
    const context = humanContext('ipc', { command: 'ls' });
    const boom = new Error('boom');
    boom.code = 'EHUMAN';
    await assert.rejects(
      humanExecution.run({ action, args: context.args, context, execute: async () => { throw boom; } }),
      (err) => err === boom,
    );
    const result = readEntries().find((e) => e.phase === 'result');
    assert.equal(result.ok, false);
    assert.equal(result.errorCode, 'EHUMAN');
  });

  it('fails closed on privilege when the audit trail cannot be written', async () => {
    const blocker = path.join(tmpDir, 'blocker');
    fs.writeFileSync(blocker, 'x');
    process.env.YAET_AUDIT_LOG_PATH = path.join(blocker, 'nested', 'audit.log');

    const action = normalizeAction({ tool: 'ssh_sudo_execute', args: { command: 'id' } });
    const context = humanContext('ipc', { command: 'id' });
    let called = false;
    await assert.rejects(
      humanExecution.run({ action, args: context.args, context, execute: async () => { called = true; return {}; } }),
      (err) => err.code === 'AUDIT_UNAVAILABLE',
    );
    assert.equal(called, false);
  });

  it('runs non-privilege actions even when the audit trail is unwritable', async () => {
    const blocker = path.join(tmpDir, 'blocker');
    fs.writeFileSync(blocker, 'x');
    process.env.YAET_AUDIT_LOG_PATH = path.join(blocker, 'nested', 'audit.log');

    const action = normalizeAction({ tool: 'local_execute', args: { command: 'ls' } });
    const context = humanContext('ipc', { command: 'ls' });
    let called = false;
    const res = await humanExecution.run({
      action,
      args: context.args,
      context,
      execute: async () => { called = true; return { ok: true }; },
    });
    assert.equal(called, true);
    assert.deepEqual(res, { ok: true });
  });

  it('writes caller = "cli" when source is cli', async () => {
    const action = normalizeAction({ tool: 'local_execute', args: { command: 'ls' } });
    const context = humanContext('cli', { command: 'ls' });
    await humanExecution.run({ action, args: context.args, context, execute: async () => ({ ok: true }) });
    const ingress = readEntries().find((e) => e.phase === 'ingress');
    assert.equal(ingress.caller, 'cli');
  });
});
