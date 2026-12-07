/**
 * Integration: the agent-facing MCP/ACP stdio path (GitHub #287).
 *
 * Not a unit test. The adapters are started as real child processes
 * (`node back/src/adapter/cli/index.js mcp|acp`), JSON-RPC travels over
 * stdin/stdout, and every case asserts BOTH the stdout response and the audit
 * file written under an isolated YAET_HOME. The unit specs call
 * `handleRequest()` directly, so they cannot catch a broken transport, a
 * missing dispatch point or an audit line that is not wired.
 *
 * One YAET_HOME per case (encrypted profiles/secrets fixtures, master key in
 * env, YAET_AUDIT_LOG_PATH pointing inside it), so cases cannot share state.
 *
 * Run in containers:
 *   npm run test:integration:docker
 * or on a machine with the production dependencies installed:
 *   YAET_HOME=$(mktemp -d) node --test test/integration/protocol/agentStdio.integration.spec.js
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');

const { encryptString } = require('../../../back/src/runtime/services/cipherFormat');

const REPO_ROOT = path.resolve(__dirname, '../../..');
const CLI = path.join(REPO_ROOT, 'back/src/adapter/cli/index.js');
const MASTER_KEY = 'yaet-integration-master';

const PROFILE = {
  id: 'it-stdio-profile',
  name: 'integration-stdio-ssh',
  profileType: 'SSH_TERMINAL',
  profileData: { SSH_TERMINAL: { host: 'sshd', port: 22, authType: 'secret', secretId: 'it-stdio-secret' } },
};
const SECRET = {
  id: 'it-stdio-secret',
  secretType: 'LOGIN_PASSWORD',
  login: 'tester',
  password: 'integration-only-password',
};

const EXCLUDED_FROM_PROMPT = ['session_attach', 'session_send', 'session_read', 'session_close', 'session_list'];

function writeHomeFixtures(home) {
  const configDir = path.join(home, '.yaet');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, 'profiles.json'),
    encryptString(JSON.stringify({ profiles: [PROFILE] }), MASTER_KEY),
  );
  fs.writeFileSync(
    path.join(configDir, 'secrets.json'),
    encryptString(JSON.stringify({ secrets: [SECRET] }), MASTER_KEY),
  );
}

/**
 * A real stdio client: spawn the adapter, write JSON-RPC lines, read responses.
 * Reads are id-agnostic (the server answers in order), which is enough for a
 * single in-flight request per case.
 */
class StdioClient {
  constructor(kind, home, auditPath) {
    this.kind = kind;
    this.auditPath = auditPath;
    this.stderr = '';
    this.pending = [];
    this.waiters = [];
    this.child = spawn(process.execPath, [CLI, kind], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        YAET_HOME: home,
        YAET_MASTER_KEY: MASTER_KEY,
        YAET_AUDIT_LOG_PATH: auditPath,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.child.stderr.on('data', (chunk) => { this.stderr += chunk.toString(); });
    this.rl = readline.createInterface({ input: this.child.stdout });
    this.rl.on('line', (line) => {
      let message;
      try { message = JSON.parse(line); } catch { message = { raw: line }; }
      const waiter = this.waiters.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      } else {
        this.pending.push(message);
      }
    });

    this.exited = new Promise((resolve) => {
      this.child.once('exit', (code, signal) => {
        this.exitInfo = { code, signal };
        for (const waiter of this.waiters.splice(0)) {
          clearTimeout(waiter.timer);
          waiter.reject(this.failure(`the ${kind} server exited before answering`));
        }
        resolve(this.exitInfo);
      });
    });
  }

  failure(message) {
    const tail = (text, n = 1500) => (text.length > n ? `…${text.slice(-n)}` : text);
    return new Error(
      `${message}\n--- stdout buffered ---\n${tail(JSON.stringify(this.pending))}\n--- stderr tail ---\n${tail(this.stderr)}`,
    );
  }

  readLine(timeoutMs = 20000) {
    if (this.pending.length > 0) return Promise.resolve(this.pending.shift());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.findIndex((w) => w.timer === timer);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(this.failure(`no response from the ${this.kind} server within ${timeoutMs}ms`));
      }, timeoutMs);
      this.waiters.push({ resolve, reject, timer });
    });
  }

  async request(payload) {
    this.child.stdin.write(JSON.stringify(payload) + '\n');
    return this.readLine();
  }

  async raw(line) {
    this.child.stdin.write(line + '\n');
  }

  async close() {
    try { this.child.stdin.end(); } catch { /* already gone */ }
    const killTimer = setTimeout(() => this.child.kill('SIGKILL'), 5000);
    await this.exited;
    clearTimeout(killTimer);
    this.rl.close();
  }
}

function auditEntries(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function auditSince(file, count) {
  return auditEntries(file).slice(count);
}

function assertChain(lines, phases, requestId) {
  assert.deepEqual(lines.map((line) => line.phase), phases);
  for (const line of lines) assert.equal(line.requestId, requestId);
}

function textOf(response) {
  return response?.result?.content?.[0]?.text
    || response?.result?.content?.text
    || '';
}

async function withClient(kind, fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `yaet-stdio-${kind}-`));
  const auditPath = path.join(home, 'audit.log');
  writeHomeFixtures(home);
  const client = new StdioClient(kind, home, auditPath);
  try {
    await fn(client, auditPath);
  } finally {
    await client.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

function protocolCases(kind, serverName, initializeResult) {
  describe(`${kind.toUpperCase()} over a real stdio subprocess`, () => {
    it('initialize returns protocolVersion and serverInfo', () => withClient(kind, async (client) => {
      const response = await client.request({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: kind === 'mcp' ? '2024-11-05' : 1 },
      });
      assert.equal(response.id, 1);
      initializeResult(response.result);
      assert.equal(response.result.serverInfo.name, serverName);
    }));

    it('an allowed tool answers and writes ingress → decision(allow) → result', () => withClient(kind, async (client, auditPath) => {
      const before = auditEntries(auditPath).length;
      const response = await client.request({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'yaet_profiles', arguments: {} },
      });

      assert.equal(response.id, 2);
      assert.equal(response.result.isError, undefined, textOf(response));
      assert.match(textOf(response), /integration-stdio-ssh/);

      const lines = auditSince(auditPath, before);
      assert.equal(lines.length, 3);
      assertChain(lines, ['ingress', 'decision', 'result'], lines[0].requestId);
      for (const line of lines) assert.equal(line.caller, kind);
      assert.equal(lines[0].tool, 'yaet_profiles');
      assert.equal(lines[1].decision, 'allow');
      assert.equal(lines[2].ok, true);
    }));

    it('a dangerous command is denied with no result line', () => withClient(kind, async (client, auditPath) => {
      const before = auditEntries(auditPath).length;
      const response = await client.request({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'local_execute', arguments: { command: 'rm -rf /tmp/yaet-stdio-must-not-exist' } },
      });

      assert.equal(response.result.isError, true);
      const body = JSON.parse(textOf(response));
      assert.equal(body.code, 'POLICY_DENIED');
      assert.equal(body.policyId, 'deny-exec-dangerous-command');

      const lines = auditSince(auditPath, before);
      assert.equal(lines.length, 2);
      assertChain(lines, ['ingress', 'decision'], lines[0].requestId);
      assert.equal(lines[1].decision, 'deny');
      assert.equal(lines[1].policyId, 'deny-exec-dangerous-command');
      assert.ok(!fs.existsSync('/tmp/yaet-stdio-must-not-exist'));
    }));

    it('an unknown tool answers -32602 and audits ingress + result(UNKNOWN_TOOL)', () => withClient(kind, async (client, auditPath) => {
      const before = auditEntries(auditPath).length;
      const response = await client.request({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'no_such_tool', arguments: {} },
      });

      assert.equal(response.error.code, -32602);
      assert.match(response.error.message, /no_such_tool/);

      const lines = auditSince(auditPath, before);
      assert.equal(lines.length, 2);
      assertChain(lines, ['ingress', 'result'], lines[0].requestId);
      assert.equal(lines[1].ok, false);
      assert.equal(lines[1].errorCode, 'UNKNOWN_TOOL');
    }));

    it('a malformed line answers -32700, writes one ingress line, and the server keeps serving', () => withClient(kind, async (client, auditPath) => {
      const before = auditEntries(auditPath).length;
      await client.raw('not json');

      const parseError = await client.readLine();
      assert.equal(parseError.id, null);
      assert.equal(parseError.error.code, -32700);

      // Proof the loop survived: a following request is still answered.
      const alive = await client.request({ jsonrpc: '2.0', id: 5, method: 'tools/list' });
      assert.equal(alive.id, 5);
      assert.ok(Array.isArray(alive.result.tools));

      const lines = auditSince(auditPath, before);
      assert.equal(lines.length, 1);
      assert.equal(lines[0].phase, 'ingress');
      assert.equal(lines[0].caller, kind);
      assert.equal(lines[0].tool, null);
      assert.ok(lines[0].args.parseError, 'the ingress line must carry args.parseError');
    }));
  });
}

protocolCases('mcp', 'YAET MCP Server', (result) => {
  assert.equal(result.protocolVersion, '2024-11-05');
  assert.ok(result.capabilities.tools);
});

protocolCases('acp', 'YAET ACP Server', (result) => {
  assert.equal(result.protocolVersion, 1);
  assert.ok(result.serverCapabilities.tools);
  assert.ok(result.serverCapabilities.sessions);
});

describe('ACP session/prompt over a real stdio subprocess', () => {
  it('runs the prompt through non-session tools with {prompt, sessionId, model}', () => withClient('acp', async (client, auditPath) => {
    const created = await client.request({
      jsonrpc: '2.0',
      id: 10,
      method: 'session/new',
      params: { cwd: '/tmp', model: 'integration-model' },
    });
    const sessionId = created.result.sessionId;
    assert.ok(sessionId);

    const before = auditEntries(auditPath).length;
    const response = await client.request({
      jsonrpc: '2.0',
      id: 11,
      method: 'session/prompt',
      params: {
        sessionId,
        prompt: [{ type: 'text', text: 'integration prompt' }],
        model: 'integration-model',
      },
    });

    const text = response.result.content.text;
    assert.match(text, /\[Tool: yaet_profiles\]/);
    for (const excluded of EXCLUDED_FROM_PROMPT) {
      assert.ok(!text.includes(`[Tool: ${excluded}]`), `session/prompt must not call ${excluded}`);
    }

    const lines = auditSince(auditPath, before);
    assert.ok(lines.length > 0, 'session/prompt must produce audit lines');
    for (const line of lines) assert.equal(line.caller, 'acp');
    const toolNames = new Set(lines.map((line) => line.tool).filter(Boolean));
    for (const excluded of EXCLUDED_FROM_PROMPT) {
      assert.ok(!toolNames.has(excluded), `session/prompt audited a call to ${excluded}`);
    }

    const profileIngress = lines.find((line) => line.phase === 'ingress' && line.tool === 'yaet_profiles');
    assert.ok(profileIngress, 'yaet_profiles must run for the prompt');
    assert.equal(profileIngress.args.prompt, 'integration prompt');
    assert.equal(profileIngress.args.sessionId, sessionId);
    assert.equal(profileIngress.args.model, 'integration-model');

    const profileChain = lines.filter((line) => line.requestId === profileIngress.requestId);
    assertChain(profileChain, ['ingress', 'decision', 'result'], profileIngress.requestId);
  }));
});
