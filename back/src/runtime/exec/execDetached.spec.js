/**
 * execDetached: background spawn, streamed reads/paging, kill, pruning and
 * resource limits. Uses real short-lived shell commands.
 * Run: node --test back/src/runtime/exec/execDetached.spec.js
 */
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createExecTools, _private } = require('./execDetached');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-exec-'));
const registries = [];

after(() => {
  for (const registry of registries) {
    for (const entry of registry.values()) {
      if (!entry.finished && entry.child) {
        try { process.kill(-entry.child.pid, 'SIGKILL'); } catch { /* gone */ }
      }
    }
  }
  _private.cleanupAllOutputDirs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function tools(opts = {}) {
  const registry = opts.registry || new Map();
  registries.push(registry);
  const list = createExecTools({ ...opts, registry });
  return { registry, by: Object.fromEntries(list.map(t => [t.name, t.handler])) };
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function waitForExit(by, pid, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await by.exec_read({ pid });
    if (last.status === 'exited') return last;
    await sleep(25);
  }
  throw new Error(`timed out waiting for pid ${pid}: ${JSON.stringify(last)}`);
}

describe('exec_detach validation', () => {
  it('requires a string command', async () => {
    const { by } = tools();
    assert.equal((await by.exec_detach({})).code, 'COMMAND_REQUIRED');
    assert.equal((await by.exec_detach({ command: 123 })).code, 'COMMAND_REQUIRED');
  });

  it('rejects a missing or non-directory cwd', async () => {
    const { by } = tools();
    const missing = await by.exec_detach({ command: 'true', cwd: path.join(tmp, 'nope') });
    assert.equal(missing.code, 'CWD_NOT_FOUND');

    const file = path.join(tmp, 'plain-file');
    fs.writeFileSync(file, 'x');
    const notDir = await by.exec_detach({ command: 'true', cwd: file });
    assert.equal(notDir.code, 'CWD_NOT_DIRECTORY');
  });

  it('rejects non-object env', async () => {
    const { by } = tools();
    assert.equal((await by.exec_detach({ command: 'true', env: 'x' })).code, 'ENV_INVALID');
    assert.equal((await by.exec_detach({ command: 'true', env: [] })).code, 'ENV_INVALID');
  });
});

describe('exec_detach + exec_read', () => {
  it('captures stdout and exit status', async () => {
    const { by } = tools();
    const started = await by.exec_detach({ command: 'printf hello' });
    assert.equal(started.ok, true);
    assert.ok(Number.isInteger(started.pid) && started.pid > 0);
    const done = await waitForExit(by, started.pid);
    assert.equal(done.stdout, 'hello');
    assert.equal(done.exitCode, 0);
    assert.equal(done.status, 'exited');
  });

  it('captures stderr separately', async () => {
    const { by } = tools();
    const { pid } = await by.exec_detach({ command: 'printf oops >&2' });
    await waitForExit(by, pid);
    const err = await by.exec_read({ pid, stream: 'stderr' });
    assert.equal(err.stderr, 'oops');
    assert.equal(err.stdout, '');
  });

  it('merges caller env into the process env', async () => {
    const { by } = tools();
    const { pid } = await by.exec_detach({ command: 'printf "$FOO"', env: { FOO: 'bar' } });
    const done = await waitForExit(by, pid);
    assert.equal(done.stdout, 'bar');
  });

  it('pages output by byte offset and limit', async () => {
    const { by } = tools();
    const { pid } = await by.exec_detach({ command: 'printf 0123456789' });
    await waitForExit(by, pid);

    const first = await by.exec_read({ pid, offset: 0, limitBytes: 4 });
    assert.equal(first.stdout, '0123');
    assert.equal(first.nextOffset, 4);
    assert.equal(first.eof, false);
    assert.equal(first.truncated, true);
    assert.equal(first.totalBytes, 10);

    const second = await by.exec_read({ pid, offset: first.nextOffset, limitBytes: 4 });
    assert.equal(second.stdout, '4567');

    const last = await by.exec_read({ pid, offset: 8, limitBytes: 4 });
    assert.equal(last.stdout, '89');
    assert.equal(last.eof, true);
    assert.equal(last.truncated, false);

    const past = await by.exec_read({ pid, offset: 100 });
    assert.equal(past.stdout, '');
    assert.equal(past.eof, true);
  });
});

describe('exec_read validation', () => {
  it('requires a pid or outputId', async () => {
    const { by } = tools();
    assert.equal((await by.exec_read({})).code, 'READ_TARGET_REQUIRED');
  });

  it('reports an unknown spilled output id', async () => {
    const { by } = tools();
    const res = await by.exec_read({ outputId: 'out_missing' });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'OUTPUT_NOT_FOUND');
  });

  it('requires a tracked pid', async () => {
    const { by } = tools();
    assert.equal((await by.exec_read({})).code, 'READ_TARGET_REQUIRED');
    const missing = await by.exec_read({ pid: 999999 });
    assert.equal(missing.code, 'PID_NOT_TRACKED');
  });

  it('rejects bad stream/offset/limit values', async () => {
    const { by } = tools();
    const { pid } = await by.exec_detach({ command: 'printf x' });
    await waitForExit(by, pid);
    assert.equal((await by.exec_read({ pid, stream: 'bogus' })).code, 'STREAM_INVALID');
    assert.equal((await by.exec_read({ pid, offset: -1 })).code, 'OFFSET_INVALID');
    assert.equal((await by.exec_read({ pid, limitBytes: -1 })).code, 'LIMIT_INVALID');
  });
});

describe('exec_kill', () => {
  it('refuses non-tracked pids', async () => {
    const { by } = tools();
    assert.equal((await by.exec_kill({})).code, 'PID_REQUIRED');
    assert.equal((await by.exec_kill({ pid: 999999 })).code, 'PID_NOT_TRACKED');
  });

  it('returns killed:false for an already-exited process', async () => {
    const { by } = tools();
    const { pid } = await by.exec_detach({ command: 'printf done' });
    await waitForExit(by, pid);
    const res = await by.exec_kill({ pid });
    assert.equal(res.ok, true);
    assert.equal(res.status, 'exited');
    assert.equal(res.killed, false);
  });

  it('terminates a running process', async () => {
    const { by } = tools();
    const { pid } = await by.exec_detach({ command: 'sleep 30' });
    const res = await by.exec_kill({ pid, timeoutSeconds: 2 });
    assert.equal(res.ok, true);
    assert.equal(res.status, 'exited');
    assert.equal(res.killed, true);
  });
});

describe('resource limits', () => {
  it('enforces maxRunningJobs', async () => {
    const { by } = tools({ maxRunningJobs: 1 });
    const first = await by.exec_detach({ command: 'sleep 30' });
    assert.equal(first.ok, true);
    try {
      const second = await by.exec_detach({ command: 'sleep 30' });
      assert.equal(second.code, 'TOO_MANY_RUNNING');
      assert.equal(second.maxRunningJobs, 1);
      assert.equal(second.running, 1);
    } finally {
      await by.exec_kill({ pid: first.pid, timeoutSeconds: 2 });
    }
  });

  it('allows maxRunningJobs:0 to disable new jobs', async () => {
    const { by } = tools({ maxRunningJobs: 0 });
    const res = await by.exec_detach({ command: 'true' });
    assert.equal(res.code, 'TOO_MANY_RUNNING');
    assert.equal(res.maxRunningJobs, 0);
  });

  it('prunes exited jobs past the retention window', async () => {
    const { by, registry } = tools({ maxTrackedJobs: 1, retentionMs: 0 });
    const first = await by.exec_detach({ command: 'printf a' });
    await waitForExit(by, first.pid);

    const second = await by.exec_detach({ command: 'printf b' });
    await waitForExit(by, second.pid);

    assert.equal(registry.size, 1);
    assert.equal(registry.has(String(first.pid)), false);
    assert.equal((await by.exec_read({ pid: first.pid })).code, 'PID_NOT_TRACKED');
  });
});
