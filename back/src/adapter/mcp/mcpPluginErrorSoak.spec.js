/**
 * #339: a plugin runtime failure must become a tool error, never a dead
 * stdio process. Real spawn of `node back/src/adapter/cli/index.js mcp`
 * (the agentStdio integration pattern) against a profile whose SSH port is
 * closed: every session_attach dials through the real out-of-process ssh
 * plugin, fails in the child, and must come back as an error result while
 * the server keeps answering. 30 failures, then tools/list, then stdin
 * EOF must exit 0 - the pre-fix process died on the first unhandled
 * rejection instead.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');

const { encryptString } = require('../../runtime/services/cipherFormat');

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const CLI = path.join(REPO_ROOT, 'back/src/adapter/cli/index.js');
const MASTER_KEY = 'yaet-soak-master';

async function freeClosedPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function pluginPids(stderr) {
  return [...stderr.matchAll(/ready \(pid (\d+)\)/g)].map((m) => Number(m[1]));
}

describe('MCP stdio soak over plugin runtime errors (#339)', () => {
  it('answers 30 failing session_attach calls as tool errors and stays alive', { timeout: 120000 }, async () => {
    const closedPort = await freeClosedPort();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-soak-'));
    const configDir = path.join(home, '.yaet');
    fs.mkdirSync(configDir, { recursive: true });
    const profile = {
      id: 'soak-profile',
      name: 'soak-closed-port',
      profileType: 'SSH_TERMINAL',
      profileData: {
        SSH_TERMINAL: { host: '127.0.0.1', port: closedPort, authType: 'secret', secretId: 'soak-secret' },
      },
    };
    const secret = {
      id: 'soak-secret', secretType: 'LOGIN_PASSWORD', login: 'tester', password: 'soak-password',
    };
    fs.writeFileSync(path.join(configDir, 'profiles.json'), encryptString(JSON.stringify({ profiles: [profile] }), MASTER_KEY));
    fs.writeFileSync(path.join(configDir, 'secrets.json'), encryptString(JSON.stringify({ secrets: [secret] }), MASTER_KEY));

    const child = spawn(process.execPath, [CLI, 'mcp'], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        YAET_HOME: home,
        YAET_MASTER_KEY: MASTER_KEY,
        YAET_AUDIT_LOG_DISABLE: '1',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    const exited = new Promise((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    const rl = readline.createInterface({ input: child.stdout });
    const pending = [];
    const waiters = [];
    rl.on('line', (line) => {
      let message;
      try { message = JSON.parse(line); } catch { message = { raw: line }; }
      const waiter = waiters.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      } else {
        pending.push(message);
      }
    });
    const readLine = (timeoutMs = 30000) => {
      if (pending.length > 0) return Promise.resolve(pending.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(
            `no response within ${timeoutMs}ms\n--- stderr tail ---\n${stderr.slice(-2000)}`,
          ));
        }, timeoutMs);
        waiters.push({ resolve, reject, timer });
      });
    };
    const request = async (payload) => {
      child.stdin.write(JSON.stringify(payload) + '\n');
      return readLine();
    };

    try {
      const init = await request({
        jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' },
      });
      assert.equal(init.id, 1);
      assert.ok(init.result.capabilities.tools);

      for (let i = 0; i < 30; i += 1) {
        const res = await request({
          jsonrpc: '2.0',
          id: 100 + i,
          method: 'tools/call',
          params: {
            name: 'session_attach',
            arguments: { target: 'ssh', profileId: 'soak-profile', waitSeconds: 0 },
          },
        });
        assert.equal(res.id, 100 + i, `response ${i} id mismatch: ${JSON.stringify(res)}`);
        assert.equal(res.result.isError, true, `response ${i} must be a tool error: ${JSON.stringify(res)}`);
        const body = JSON.parse(res.result.content[0].text);
        assert.equal(body.ok, false, `response ${i}: ${JSON.stringify(body)}`);
        assert.match(body.error || '', /ECONNREFUSED|connect/i, `response ${i}: ${JSON.stringify(body)}`);
      }

      // Still serving after 30 plugin failures.
      assert.equal(child.exitCode, null, 'the MCP process must still be alive after the soak');
      const alive = await request({ jsonrpc: '2.0', id: 999, method: 'tools/list' });
      assert.equal(alive.id, 999);
      assert.ok(Array.isArray(alive.result.tools));
      assert.ok(alive.result.tools.some((t) => t.name === 'session_attach'));
    } finally {
      try { child.stdin.end(); } catch { /* already gone */ }
      const killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 5000);
      const exitInfo = await exited;
      clearTimeout(killTimer);
      rl.close();
      // The forked ssh plugin child is reaped by pid when the MCP host exiting
      // did not take it down with it.
      for (const pid of pluginPids(stderr)) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
      fs.rmSync(home, { recursive: true, force: true });
      assert.equal(exitInfo.code, 0, `MCP process must exit 0 on stdin EOF, got ${JSON.stringify(exitInfo)}\nstderr:\n${stderr.slice(-2000)}`);
    }
  });
});
