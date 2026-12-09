/**
 * Integration: a configured "custom command" profile really launches a process
 * (GitHub manual plan §6). Not a mock: `createCustomProcessOps` spawns a real
 * shell command, its side effect is read from the filesystem, and its stdout is
 * observed on the log the IPC layer would write to.
 *
 * Run in containers:
 *   npm run test:integration:docker
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createCustomProcessOps } = require('../../../back/src/runtime/ops/exec');

function makeLog() {
  const lines = [];
  const record = (level) => (...args) => lines.push([level, ...args].join(' '));
  return {
    lines,
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    log: record('log'),
    debug: record('debug'),
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition, { timeout = 10000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (condition()) return;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${label}`);
}

test('a custom command runs, its side effect lands and its output is logged', async () => {
  const log = makeLog();
  const ops = createCustomProcessOps({ log });
  const target = path.join(os.tmpdir(), `yaet-custom-${process.pid}-${Date.now()}.txt`);

  try {
    const sessionKey = await ops.open(`sh -c 'printf hello > "${target}"; echo launched'`);
    assert.match(sessionKey, /^custom_/);

    await waitFor(
      () => fs.existsSync(target) && fs.readFileSync(target, 'utf8') === 'hello',
      { label: 'the command side effect' },
    );
    await waitFor(
      () => log.lines.some((line) => line.includes('launched')),
      { label: 'the child stdout in the log' },
    );
  } finally {
    ops.closeAll();
    fs.rmSync(target, { force: true });
  }
});

test('a command whose program does not exist is refused', async () => {
  const ops = createCustomProcessOps({ log: makeLog() });
  try {
    await assert.rejects(
      () => ops.open('__yaet_no_such_program__ --flag'),
      /Executable not found or not accessible/,
    );
  } finally {
    ops.closeAll();
  }
});
