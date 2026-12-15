/**
 * #339: the headless entries must survive an unhandled rejection from plugin
 * infrastructure. Before the fix, `session_send` after a failed attach threw
 * PLUGIN_CAPABILITY_NOT_IMPLEMENTED out of a promise nobody awaited and Node
 * terminated the MCP stdio process (exit 1).
 *
 * The guards now live in `hostGuards.js` so this can be tested for real: the
 * child installs them, rejects with nobody listening, and must still be alive
 * afterwards. Removing the guards (mutation) makes the child die with the
 * default unhandledRejection behaviour, and this test goes red.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');

const GUARDS = path.join(__dirname, 'hostGuards.js');

function runChild(body) {
  const script = `
    const { installHostSurvivalGuards } = require(${JSON.stringify(GUARDS)});
    const logged = [];
    installHostSurvivalGuards({ error: (m) => { logged.push(m); console.error('GUARD: ' + m); } });
    ${body}
  `;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => { out += c.toString(); });
    child.stderr.on('data', (c) => { err += c.toString(); });
    child.once('exit', (code, signal) => resolve({ code, signal, out, err }));
  });
}

test('survives an unhandled rejection and keeps serving (#339)', async () => {
  const r = await runChild(`
    Promise.reject(Object.assign(new Error('plugin capability missing'), { code: 'PLUGIN_CAPABILITY_NOT_IMPLEMENTED' }));
    setTimeout(() => { process.stdout.write('ALIVE'); process.exit(0); }, 250);
  `);
  assert.equal(r.code, 0, `process must stay alive, got code=${r.code} signal=${r.signal}\n${r.err}`);
  assert.equal(r.out, 'ALIVE');
  assert.match(r.err, /unhandledRejection \(kept serving\): plugin capability missing/);
});

test('survives an uncaught exception from a plugin callback (#339)', async () => {
  const r = await runChild(`
    setTimeout(() => { throw new Error('plugin callback boom'); }, 10);
    setTimeout(() => { process.stdout.write('ALIVE'); process.exit(0); }, 250);
  `);
  assert.equal(r.code, 0, `process must stay alive, got code=${r.code} signal=${r.signal}\n${r.err}`);
  assert.equal(r.out, 'ALIVE');
  assert.match(r.err, /uncaughtException \(kept serving\): plugin callback boom/);
});

test('installing twice does not double-log or double-handle', async () => {
  const r = await runChild(`
    installHostSurvivalGuards({ error: (m) => console.error('GUARD2: ' + m) });
    Promise.reject(new Error('once'));
    setTimeout(() => process.exit(0), 250);
  `);
  assert.equal(r.code, 0, r.err);
  assert.equal((r.err.match(/unhandledRejection \(kept serving\)/g) || []).length, 1, r.err);
});

test('uninstall removes the guards (they are not a permanent global)', async () => {
  const r = await runChild(`
    const un = installHostSurvivalGuards({ error: (m) => console.error('G: ' + m) });
    un();
    Promise.reject(new Error('should crash'));
    setTimeout(() => { process.stdout.write('STILL_ALIVE'); process.exit(0); }, 250);
  `);
  assert.notEqual(r.code, 0, 'without the guard Node must terminate on the rejection');
  assert.doesNotMatch(r.out, /STILL_ALIVE/);
});
