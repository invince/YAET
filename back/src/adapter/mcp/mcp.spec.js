/**
 * Unit tests for the MCP B4 completion (resources + prompts).
 * Run: node --test src-protocol/mcp/mcp.spec.js
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const CryptoJS = require('crypto-js');
const { MCPServer } = require('./server');
const { createResources } = require('./resources');
const { createPrompts } = require('./prompts');
const { registerAll } = require('./setup');
const { createSCPTools } = require('../../runtime/tools/shared/scp');
const { createKnownHostsTools } = require('../../runtime/tools/shared/knownHosts');
const execDetached = require('../../runtime/exec/execDetached');
const { createExecTools } = execDetached;
const { KnownHostsService, fingerprintSHA256 } = require('../../runtime/services/knownHostsService');
const { remoteParentDir, remoteBaseName, joinRemote, normalizeRemotePath } = require('../../runtime/exec/pathUtil');
const { buildExecResult, maxOutputBytes } = require('../../runtime/exec/toolResult');
const { localExec, runSshCommand } = require('../../runtime/exec/execShared');
const { resolveConfig } = require('../../runtime/credentials/credentialResolver');
const { createSessionAttachTools } = require('../../runtime/session/sessionAttach');
const { PolicyStore, policyContextFor } = require('../../runtime/policy/policyConfig');

process.env.YAET_AUDIT_LOG_DISABLE = '1';

const MASTER_KEY = 'test-master-key';

function makeServer(createSession) {
  const server = new MCPServer({ name: 'test', version: '0.0.1' });
  registerAll(server, async () => MASTER_KEY, null, createSession);
  return server;
}

/**
 * Real profile fixture: an encrypted profiles.json/secrets.json pair in a temp
 * YAET_HOME. Suites that used to pass `{host, username, password}` straight to a
 * tool now pass `profileId` and let the *real* resolver run — the credential rule
 * is then exercised by every case instead of only by the dedicated ones.
 */
function makeProfileHome(profiles, secrets) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-mcp-fixture-'));
  const dir = path.join(home, '.yaet');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'profiles.json'), CryptoJS.AES.encrypt(JSON.stringify({ profiles }), MASTER_KEY).toString());
  fs.writeFileSync(path.join(dir, 'secrets.json'), CryptoJS.AES.encrypt(JSON.stringify({ secrets }), MASTER_KEY).toString());
  return home;
}

function sshFixture(id, name, { host = '127.0.0.1', login = 'root' } = {}) {
  return [
    {
      id,
      name,
      profileType: 'SSH_TERMINAL',
      category: 'TERMINAL',
      profileData: { SSH_TERMINAL: { host, login, authType: 'secret', secretId: `s-${id}` } },
    },
    { id: `s-${id}`, secretType: 'SSH_KEY', login, key: '[REDACTED PRIVATE KEY]' },
  ];
}

function fakeSessionWithSudo(result) {
  return () => ({
    exec: async () => result,
    execWithSudo: async () => result,
  });
}

describe('MCP resources', () => {
  let home;
  let prevHome;
  beforeEach(() => {
    prevHome = process.env.YAET_HOME;
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-mcp-'));
    process.env.YAET_HOME = home;
    const dir = path.join(home, '.yaet');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'settings.json'),
      JSON.stringify({ ai: { mode: 'web', model: 'gpt-x', token: 'SECRET-TOKEN' } }),
    );
    const profiles = {
      profiles: [
        {
          id: 'p1', name: 'web-01', profileType: 'SSH_TERMINAL', category: 'TERMINAL',
          profileData: { SSH_TERMINAL: { host: '10.0.0.1', login: 'root', password: 'pw' } },
        },
      ],
    };
    fs.writeFileSync(path.join(dir, 'profiles.json'), CryptoJS.AES.encrypt(JSON.stringify(profiles), MASTER_KEY).toString());
  });
  afterEach(() => {
    if (prevHome === undefined) delete process.env.YAET_HOME;
    else process.env.YAET_HOME = prevHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('resources/list exposes yaet://profiles and yaet://settings/ai', async () => {
    const res = await makeServer().handleRequest({ id: 1, method: 'resources/list' });
    const uris = res.result.resources.map((r) => r.uri).sort();
    assert.deepEqual(uris, ['yaet://profiles', 'yaet://settings/ai']);
  });

  it('yaet://profiles exposes identity only (no hosts/credentials)', async () => {
    const res = await makeServer().handleRequest({ id: 1, method: 'resources/read', params: { uri: 'yaet://profiles' } });
    const list = JSON.parse(res.result.contents[0].text);
    assert.equal(list.length, 1);
    assert.deepEqual(Object.keys(list[0]).sort(), ['category', 'group', 'id', 'name', 'profileType']);
  });

  it('yaet://settings/ai redacts the token', async () => {
    const res = await makeServer().handleRequest({ id: 1, method: 'resources/read', params: { uri: 'yaet://settings/ai' } });
    const ai = JSON.parse(res.result.contents[0].text);
    assert.equal(ai.model, 'gpt-x');
    assert.notEqual(ai.token, 'SECRET-TOKEN');
  });

  it('unknown resource URIs are rejected', async () => {
    const res = await makeServer().handleRequest({ id: 1, method: 'resources/read', params: { uri: 'yaet://nope' } });
    assert.equal(res.error.code, -32602);
  });
});

describe('MCP prompts', () => {
  it('prompts/list exposes backup-audit and batch-upgrade', async () => {
    const res = await makeServer().handleRequest({ id: 1, method: 'prompts/list' });
    const names = res.result.prompts.map((p) => p.name).sort();
    assert.deepEqual(names, ['backup-audit', 'batch-upgrade']);
  });

  it('prompts/get backup-audit returns a safety-scoped workflow', async () => {
    const res = await makeServer().handleRequest({ id: 1, method: 'prompts/get', params: { name: 'backup-audit' } });
    assert.equal(res.result.messages.length, 1);
    assert.match(res.result.messages[0].content.text, /备份巡检/);
    assert.match(res.result.messages[0].content.text, /never print/i);
  });

  it('prompts/get batch-upgrade interpolates command and target', async () => {
    const res = await makeServer().handleRequest({
      id: 1, method: 'prompts/get',
      params: { name: 'batch-upgrade', arguments: { command: 'apt upgrade -y', target: 'prod' } },
    });
    assert.match(res.result.messages[0].content.text, /apt upgrade -y/);
    assert.match(res.result.messages[0].content.text, /prod/);
    assert.match(res.result.messages[0].content.text, /SEQUENTIALLY/);
  });

  it('unknown prompts are rejected', async () => {
    const res = await makeServer().handleRequest({ id: 1, method: 'prompts/get', params: { name: 'nope' } });
    assert.equal(res.error.code, -32602);
  });
});

describe('MCP audit log', () => {
  let tmp;
  let prevLog;
  let prevDisable;
  let prevHome;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-mcp-audit-'));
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

  it('records tool calls with required fields and no credentials', async () => {
    // 裸 handler 现在也走 execution 生命周期（#291）。
    const server = new MCPServer({ name: 'test', version: '0' });
    server.registerTool('local_execute', 'd', { type: 'object' }, async (args) => ({
      ok: true, exitCode: 0, stdout: 'ok', stderr: '', truncated: false, totalBytes: 2,
      _echo: args.command,
    }));
    const res = await server.handleRequest({
      id: 1, method: 'tools/call',
      params: { name: 'local_execute', arguments: { command: 'echo hi', password: 'SECRET', cwd: '/tmp' } },
    });
    assert.equal(res.result.isError, undefined);
    const entries = fs.readFileSync(process.env.YAET_AUDIT_LOG_PATH, 'utf8')
      .trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(entries.map((e) => e.phase), ['ingress', 'decision', 'result']);
    assert.equal(new Set(entries.map((e) => e.requestId)).size, 1);
    for (const entry of entries) assert.equal(entry.caller, 'mcp');
    assert.ok(entries.find((e) => e.phase === 'decision').policyId);
    // The detail that used to live in the legacy top-level fields now lives in
    // `args` (command/cwd) plus the coarse verb-derived target: assert both so
    // the information cannot silently disappear again.
    const ingress = entries.find((e) => e.phase === 'ingress');
    assert.equal(ingress.target, 'local');
    assert.equal(ingress.args.command, 'echo hi');
    assert.equal(ingress.args.password, '[REDACTED]');
    assert.equal(entries.find((e) => e.phase === 'result').ok, true);
    const raw = fs.readFileSync(process.env.YAET_AUDIT_LOG_PATH, 'utf8');
    assert.doesNotMatch(raw, /SECRET/);
  });

  it('records an unknown tool name as ingress+result with one requestId', async () => {
    const server = new MCPServer({ name: 'test', version: '0' });
    const res = await server.handleRequest({
      id: 1, method: 'tools/call',
      params: { name: 'no_such_tool', arguments: { command: 'x' } },
    });
    assert.equal(res.error.code, -32602);
    const entries = fs.readFileSync(process.env.YAET_AUDIT_LOG_PATH, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(entries.map((e) => e.phase), ['ingress', 'result']);
    assert.equal(entries[0].tool, 'no_such_tool');
    assert.equal(entries[0].requestId, entries[1].requestId);
    assert.equal(entries[1].errorCode, 'UNKNOWN_TOOL');
  });

  it('records thrown tool errors as ok:false', async () => {
    // 裸 handler 现在也走 execution 生命周期（#291）。
    const server = new MCPServer({ name: 'test', version: '0' });
    server.registerTool('boom', 'd', { type: 'object' }, async () => { throw new Error('bad'); });
    const res = await server.handleRequest({ id: 1, method: 'tools/call', params: { name: 'boom', arguments: { command: 'x' } } });
    assert.equal(res.result.isError, true);
    const entries = fs.readFileSync(process.env.YAET_AUDIT_LOG_PATH, 'utf8')
      .trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(entries.map((e) => e.phase), ['ingress', 'decision', 'result']);
    const entry = entries.find((e) => e.phase === 'result');
    assert.equal(entry.tool, 'boom');
    assert.equal(entry.ok, false);
    assert.equal(entry.exitCode, null);
  });
});

describe('MCP capabilities', () => {
  it('initialize advertises resources+prompts only when registered', async () => {
    const full = await makeServer().handleRequest({ id: 1, method: 'initialize', params: {} });
    assert.ok(full.result.capabilities.tools);
    assert.ok(full.result.capabilities.resources);
    assert.ok(full.result.capabilities.prompts);

    const bare = new MCPServer();
    const res = await bare.handleRequest({ id: 1, method: 'initialize', params: {} });
    assert.equal(res.result.capabilities.resources, undefined);
    assert.equal(res.result.capabilities.prompts, undefined);
  });

  it('registerAll wires tools, resources and prompts together', () => {
    const server = new MCPServer();
    registerAll(server, async () => MASTER_KEY, null, undefined);
    assert.ok(server.tools.size > 0);
    assert.equal(server.resources.size, 2);
    assert.equal(server.prompts.size, 2);
    assert.ok(server.tools.has('ssh_execute'));
    assert.ok(server.tools.has('yaet_profiles'));
    assert.ok(server.tools.has('yaet_known_hosts'));
    assert.ok(server.tools.has('scp_stat'));
    assert.ok(server.tools.has('scp_rename'));
    assert.ok(server.tools.has('scp_mkdir'));
    assert.ok(server.tools.has('scp_chmod'));
    assert.ok(!server.tools.has('tunnel_list'));
    assert.ok(!server.tools.has('tunnel_open'));
    assert.ok(!server.tools.has('tunnel_close'));
    assert.ok(server.tools.has('exec_detach'));
    assert.ok(server.tools.has('exec_read'));
    assert.ok(server.tools.has('exec_kill'));
    assert.ok(server.tools.has('session_attach'));
    assert.ok(server.tools.has('session_send'));
    assert.ok(server.tools.has('session_read'));
    assert.ok(server.tools.has('session_close'));
    assert.ok(server.tools.has('session_list'));
  });
});

describe('MCP prompt registry validation', () => {
  it('missing required prompt arguments are rejected', async () => {
    const server = new MCPServer();
    for (const p of createPrompts()) server.registerPrompt(p.name, p.description, p.arguments, p.handler);
    server.registerPrompt('needs-arg', 'd', [{ name: 'x', description: 'd', required: true }], async () => ({ messages: [] }));
    const res = await server.handleRequest({ id: 1, method: 'prompts/get', params: { name: 'needs-arg', arguments: {} } });
    assert.equal(res.error.code, -32602);
    assert.match(res.error.message, /x/);
  });

  it('resource read failures surface as error contents, not throws', async () => {
    const server = new MCPServer();
    for (const r of createResources(async () => { throw new Error('no key'); })) {
      server.registerResource(r.uri, r.name, r.description, r.handler);
    }
    const res = await server.handleRequest({ id: 1, method: 'resources/read', params: { uri: 'yaet://profiles' } });
    assert.equal(res.result.isError, true);
  });
});

describe('MCP exec tool contract', () => {
  it('buildExecResult truncates per stream and marks truncation', () => {
    const prev = process.env.YAET_MCP_MAX_OUTPUT_BYTES;
    process.env.YAET_MCP_MAX_OUTPUT_BYTES = '50';
    try {
      const result = buildExecResult({
        exitCode: 0,
        stdout: 'x'.repeat(200),
        stderr: 'e'.repeat(10),
      });
      assert.equal(result.ok, true);
      assert.equal(result.exitCode, 0);
      assert.equal(result.truncated, true);
      assert.equal(result.stdout.length, 50);
      assert.equal(result.stderr, 'e'.repeat(10));
      assert.equal(result.totalBytes, 210);
      assert.match(result.hint, /capped/);
      assert.ok(result.stdout.includes('x'));
    } finally {
      if (prev === undefined) delete process.env.YAET_MCP_MAX_OUTPUT_BYTES;
      else process.env.YAET_MCP_MAX_OUTPUT_BYTES = prev;
    }
  });

  it('localExec preserves nonzero exit codes as data', async () => {
    const result = await localExec(`"${process.execPath}" -e "process.stdout.write('done');process.exit(3)"`);
    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 3);
    assert.equal(result.stdout, 'done');
    assert.equal(result.stderr, '');
    assert.equal(result.error, undefined);
  });

  it('localExec keeps stdout and stderr separate', async () => {
    const result = await localExec(`"${process.execPath}" -e "process.stdout.write('hi');process.stderr.write('bad');process.exit(4)"`);
    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 4);
    assert.equal(result.stdout, 'hi');
    assert.equal(result.stderr, 'bad');
  });

  it('runSshCommand returns structured result for successful sessions', async () => {
    const session = {
      exec: async (command) => {
        assert.equal(command, 'ls');
        return { stdout: 'ok\n', stderr: 'warn\n', exitCode: 1 };
      },
    };
    const result = await runSshCommand(session, 'ls');
    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 1);
    assert.equal(result.stdout, 'ok\n');
    assert.equal(result.stderr, 'warn\n');
  });

  it('runSshCommand converts thrown host-key errors into ok:false results with machine code', async () => {
    const session = {
      exec: async () => {
        throw Object.assign(new Error('No matching host key algorithm found'), { code: 'HOST_KEY_UNKNOWN' });
      },
    };
    const result = await runSshCommand(session, 'ls');
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, null);
    assert.equal(result.code, 'HOST_KEY_UNKNOWN');
    assert.match(result.error, /No matching host key algorithm/);
  });

  it('server marks ok:false results as tool errors but not nonzero exit codes', async () => {
    const server = new MCPServer();
    server.registerTool('fail', 'd', { type: 'object' }, async () => ({
      ok: false, exitCode: null, stdout: '', stderr: 'boom', error: 'boom', truncated: false, totalBytes: 0,
    }));
    server.registerTool('nonzero', 'd', { type: 'object' }, async () => ({
      ok: true, exitCode: 7, stdout: 'partial', stderr: '', truncated: false, totalBytes: 7,
    }));

    const failed = await server.handleRequest({ id: 1, method: 'tools/call', params: { name: 'fail', arguments: {} } });
    assert.equal(failed.result.isError, true);
    assert.match(failed.result.content[0].text, /"ok": false/);

    const nonzero = await server.handleRequest({ id: 1, method: 'tools/call', params: { name: 'nonzero', arguments: {} } });
    assert.equal(nonzero.result.isError, undefined);
    assert.match(nonzero.result.content[0].text, /"exitCode": 7/);
  });
});

describe('MCP session_attach tool contract', () => {
  // Real fixture profile: these cases go through resolveAgentProfileConfig, so
  // every one of them also proves the tool takes a profile and nothing else.
  let home;
  let prevHome;

  beforeEach(() => {
    prevHome = process.env.YAET_HOME;
    const [profileEntry, secretEntry] = sshFixture('p-pty', 'pty-fixture');
    home = makeProfileHome([profileEntry], [secretEntry]);
    process.env.YAET_HOME = home;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.YAET_HOME;
    else process.env.YAET_HOME = prevHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  function fakeTerminal(initialOutput = 'remote $ ', responses = {}) {
    const session = new EventEmitter();
    session._connected = true;
    session.connect = async () => {
      setTimeout(() => {
        if (session._connected) session.emit('output', { data: initialOutput });
      }, 5);
    };
    session.write = async (data) => {
      if (!session._connected) return false;
      const line = String(data).replace(/\n$/, '');
      const output = responses[line] == null ? `${line}\r\nremote $ ` : responses[line];
      setTimeout(() => {
        if (session._connected) session.emit('output', { data: output });
      }, 5);
      return true;
    };
    session.close = async () => {
      session._connected = false;
      session.emit('disconnect', { hadError: false });
    };
    session.isConnected = () => session._connected;
    return session;
  }

  function handlers(tools) {
    return Object.fromEntries(tools.map((t) => [t.name, t.handler]));
  }

  it('registers PTY session tools with stateful send/read schemas', () => {
    const tools = createSessionAttachTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    const attach = byName.get('session_attach');
    const send = byName.get('session_send');
    const read = byName.get('session_read');
    const close = byName.get('session_close');
    const list = byName.get('session_list');

    assert.deepEqual(attach.inputSchema.properties.target.enum, ['ssh', 'local']);
    assert.equal(attach.inputSchema.additionalProperties, false);
    assert.deepEqual(send.inputSchema.required, ['sessionId', 'input']);
    assert.deepEqual(read.inputSchema.required, ['sessionId']);
    assert.deepEqual(close.inputSchema.required, ['sessionId']);
    assert.equal(list.inputSchema.properties.target, undefined);
  });

  it('attaches to a PTY, sends input, reads deltas, lists, then closes', async () => {
    const pty = fakeTerminal('remote $ ');
    const h = handlers(createSessionAttachTools({
      createSshSession: () => pty,
      createLocalSession: () => pty,
      getMasterKey: async () => MASTER_KEY,
    }));

    const started = await h.session_attach({ profileId: 'p-pty', waitSeconds: 0.2, idleMs: 10 });
    assert.equal(started.ok, true);
    assert.match(started.sessionId, /^ssh-/);
    assert.equal(started.running, true);
    assert.equal(started.closed, false);
    assert.equal(started.idle, true);
    assert.match(started.stdout, /remote \$ /);
    assert.ok(started.nextOffset >= Buffer.byteLength(started.stdout, 'utf8'));

    const sent = await h.session_send({ sessionId: started.sessionId, input: 'whoami', waitSeconds: 0.2, idleMs: 10 });
    assert.equal(sent.ok, true);
    assert.equal(sent.idle, true);
    assert.match(sent.stdout, /whoami/);
    assert.ok(sent.nextOffset > started.nextOffset);

    const idleRead = await h.session_read({ sessionId: started.sessionId, waitSeconds: 0 });
    assert.equal(idleRead.ok, true);
    assert.equal(idleRead.stdout, '');

    const listed = await h.session_list({});
    assert.equal(listed.count, 1);
    assert.deepEqual(listed.sessions[0].sessionId, started.sessionId);

    const closed = await h.session_close({ sessionId: started.sessionId });
    assert.equal(closed.ok, true);
    assert.equal(closed.closed, true);

    const missing = await h.session_send({ sessionId: started.sessionId, input: 'x' });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'SESSION_NOT_FOUND');

    const afterClose = await h.session_list();
    assert.equal(afterClose.count, 0);
  });

  it('attaches local targets when no SSH fields are provided', async () => {
    const pty = fakeTerminal('local $ ');
    const h = handlers(createSessionAttachTools({ createLocalSession: () => pty }));

    const started = await h.session_attach({ target: 'local', waitSeconds: 0.2, idleMs: 10 });
    assert.equal(started.ok, true);
    assert.match(started.sessionId, /^local-/);
    assert.match(started.stdout, /local \$ /);

    const closed = await h.session_close({ sessionId: started.sessionId });
    assert.equal(closed.ok, true);
  });

  it('surfaces PTY exit when shell exits on its own', async () => {
    const h = handlers(createSessionAttachTools());

    const started = await h.session_attach({ waitSeconds: 0.2, idleMs: 10, rows: 24, cols: 80 });
    assert.equal(started.ok, true);

    await h.session_send({ sessionId: started.sessionId, input: 'exit 3', waitSeconds: 0.1, idleMs: 10 });

    // Poll on a wall-clock budget, not a fixed number of reads: an echo can be
    // returned immediately, so 50 iterations is not "10 seconds" — under load the
    // loop could finish before the PTY's exit event was dispatched.
    let final = null;
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      final = await h.session_read({ sessionId: started.sessionId, waitSeconds: 0.2, idleMs: 10 });
      if (final && final.closed) break;
    }

    assert.ok(final);
    assert.equal(final.closed, true, `session never reported the exit: ${JSON.stringify(final)}`);
    assert.equal(final.running, false);
    assert.equal(final.exitCode, 3);
    assert.ok(final.endedAt);
  });

  it('maps SSH host-key attach failures to machine codes', async () => {
    const session = {
      on() {},
      off() {},
      removeAllListeners() {},
      connect: async () => {
        throw Object.assign(new Error('No matching host key algorithm found'), { code: 'HOST_KEY_UNKNOWN' });
      },
      close: async () => {},
    };
    const h = handlers(createSessionAttachTools({ createSshSession: () => session, getMasterKey: async () => MASTER_KEY }));

    const failed = await h.session_attach({ profileId: 'p-pty' });
    assert.equal(failed.ok, false);
    assert.equal(failed.code, 'HOST_KEY_UNKNOWN');
    assert.match(failed.error, /host key/i);
    assert.match(failed.hint, /host key/i);
  });

  it('rejects unsupported session targets', async () => {
    const h = handlers(createSessionAttachTools());
    const failed = await h.session_attach({ target: 'ftp', profileId: 'p-pty' });
    assert.equal(failed.ok, false);
    assert.equal(failed.code, 'TARGET_INVALID');
  });
});

describe('MCP SSH profile resolution', () => {
  let home;
  let prevHome;

  function sshProfile(id, name, secretId) {
    return {
      id,
      name,
      profileType: 'SSH_TERMINAL',
      category: 'TERMINAL',
      profileData: {
        SSH_TERMINAL: {
          host: '127.0.0.1',
          login: 'ignored',
          authType: 'secret',
          secretId,
        },
      },
    };
  }

  function keySecret(id, login) {
    return {
      id,
      secretType: 'SSH_KEY',
      login,
      key: '-----BEGIN OPENSSH PRIVATE KEY-----\\nkey\\n-----END OPENSSH PRIVATE KEY-----',
    };
  }

  beforeEach(() => {
    prevHome = process.env.YAET_HOME;
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-mcp-profile-'));
    process.env.YAET_HOME = home;
    const dir = path.join(home, '.yaet');
    fs.mkdirSync(dir, { recursive: true });
    const profiles = {
      profiles: [
        sshProfile('p-key', 'key-01', 's-key'),
        sshProfile('p-amb-a', 'ambiguous-a', 's-amb-a'),
        sshProfile('p-amb-b', 'ambiguous-b', 's-amb-b'),
        {
          id: 'p-rest',
          name: 'api-gateway',
          profileType: 'REST',
          category: 'API',
          profileData: { REST: { baseUrl: 'http://127.0.0.1' } },
        },
      ],
    };
    const secrets = {
      secrets: [
        keySecret('s-key', 'root'),
        keySecret('s-amb-a', 'root'),
        keySecret('s-amb-b', 'root'),
      ],
    };
    fs.writeFileSync(path.join(dir, 'profiles.json'), CryptoJS.AES.encrypt(JSON.stringify(profiles), MASTER_KEY).toString());
    fs.writeFileSync(path.join(dir, 'secrets.json'), CryptoJS.AES.encrypt(JSON.stringify(secrets), MASTER_KEY).toString());
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.YAET_HOME;
    else process.env.YAET_HOME = prevHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('yaet_profiles returns stable profile ids', async () => {
    const res = await makeServer().handleRequest({ id: 1, method: 'tools/call', params: { name: 'yaet_profiles', arguments: {} } });
    const parsed = JSON.parse(res.result.content[0].text);
    assert.deepEqual(parsed.profiles.map((p) => p.id).sort(), ['p-amb-a', 'p-amb-b', 'p-key']);
  });

  it('ssh_sudo_execute accepts exact profileId and reports missing sudo password', async () => {
    const res = await makeServer(fakeSessionWithSudo({
      stdout: '', stderr: 'sudo: a password is required', exitCode: 1,
    })).handleRequest({
      id: 1,
      method: 'tools/call',
      params: { name: 'ssh_sudo_execute', arguments: { profileId: 'p-key', command: 'true' } },
    });
    const parsed = JSON.parse(res.result.content[0].text);
    assert.equal(res.result.isError, true);
    assert.equal(parsed.code, 'SUDO_PASSWORD_MISSING');
    assert.match(parsed.error, /p-key/);
  });

  it('ssh_sudo_execute resolves a unique profile name prefix', async () => {
    const res = await makeServer(fakeSessionWithSudo({
      stdout: '', stderr: 'sudo: a password is required', exitCode: 1,
    })).handleRequest({
      id: 1,
      method: 'tools/call',
      params: { name: 'ssh_sudo_execute', arguments: { profileName: 'key-0', command: 'true' } },
    });
    const parsed = JSON.parse(res.result.content[0].text);
    assert.equal(res.result.isError, true);
    assert.equal(parsed.code, 'SUDO_PASSWORD_MISSING');
    assert.match(parsed.error, /key-01/);
  });

  it('ssh_sudo_execute allows NOPASSWD sudo without a stored password', async () => {
    const res = await makeServer(fakeSessionWithSudo({
      stdout: '0\n', stderr: '', exitCode: 0,
    })).handleRequest({
      id: 1,
      method: 'tools/call',
      params: { name: 'ssh_sudo_execute', arguments: { profileId: 'p-key', command: 'id -u' } },
    });
    const parsed = JSON.parse(res.result.content[0].text);
    assert.equal(res.result.isError, undefined);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.exitCode, 0);
    assert.equal(parsed.stdout, '0\n');
  });

  it('ambiguous profile references surface candidate data', async () => {
    const res = await makeServer().handleRequest({
      id: 1,
      method: 'tools/call',
      params: { name: 'ssh_execute', arguments: { profileName: 'ambiguous', command: 'ls' } },
    });
    assert.equal(res.result.isError, true);
    assert.match(res.result.content[0].text, /ambiguous/);
    assert.deepEqual(res.result.data.candidates.map((c) => c.id).sort(), ['p-amb-a', 'p-amb-b']);
  });

  it('unknown profile references surface SSH candidates', async () => {
    const res = await makeServer().handleRequest({
      id: 1,
      method: 'tools/call',
      params: { name: 'ssh_execute', arguments: { profileId: 'nope', command: 'ls' } },
    });
    assert.equal(res.result.isError, true);
    assert.match(res.result.content[0].text, /not found/);
    assert.deepEqual(res.result.data.candidates.map((c) => c.id).sort(), ['p-amb-a', 'p-amb-b', 'p-key']);
  });

  it('non-SSH profiles are rejected explicitly', async () => {
    const res = await makeServer().handleRequest({
      id: 1,
      method: 'tools/call',
      params: { name: 'ssh_execute', arguments: { profileId: 'p-rest', command: 'ls' } },
    });
    assert.equal(res.result.isError, true);
    assert.match(res.result.content[0].text, /not an SSH profile/);
  });

  it('rejects manual plaintext password by default and points to profileName', async () => {
    const prev = process.env.YAET_MCP_ALLOW_PLAINTEXT;
    delete process.env.YAET_MCP_ALLOW_PLAINTEXT;
    try {
      const error = await resolveConfig(
        { host: '10.0.0.9', username: 'root', password: 'secret' },
        async () => MASTER_KEY,
      ).then(() => null, (e) => e);
      assert.ok(error);
      assert.equal(error.code, 'PLAINTEXT_PASSWORD_FORBIDDEN');
      assert.match(error.message, /profileName/);
    } finally {
      if (prev === undefined) delete process.env.YAET_MCP_ALLOW_PLAINTEXT;
      else process.env.YAET_MCP_ALLOW_PLAINTEXT = prev;
    }
  });

  it('allows manual plaintext password when YAET_MCP_ALLOW_PLAINTEXT=1', async () => {
    const prev = process.env.YAET_MCP_ALLOW_PLAINTEXT;
    process.env.YAET_MCP_ALLOW_PLAINTEXT = '1';
    try {
      const config = await resolveConfig(
        { host: '10.0.0.9', username: 'root', password: 'secret' },
        async () => MASTER_KEY,
      );
      assert.equal(config.password, 'secret');
    } finally {
      if (prev === undefined) delete process.env.YAET_MCP_ALLOW_PLAINTEXT;
      else process.env.YAET_MCP_ALLOW_PLAINTEXT = prev;
    }
  });

  it('ssh_execute rejects manual connection fields as a tool error', async () => {
    const res = await makeServer(fakeSessionWithSudo({
      stdout: '', stderr: '', exitCode: 0,
    })).handleRequest({
      id: 1,
      method: 'tools/call',
      params: { name: 'ssh_execute', arguments: { host: '10.0.0.9', username: 'root', password: 'secret', command: 'ls' } },
    });
    assert.equal(res.result.isError, true);
    assert.equal(res.result.structuredContent.code, 'MANUAL_CREDENTIALS_FORBIDDEN');
    assert.match(res.result.content[0].text, /profileId|profileName/);
    // #274: the rejection must not hand the caller back the address it passed in
    assert.doesNotMatch(res.result.content[0].text, /10\.0\.0\.9/);
  });
});


describe('MCP known_hosts tool', () => {
  let dir;
  let svc;
  const keyBase64 = Buffer.alloc(64, 7).toString('base64');
  const sha256 = fingerprintSHA256(keyBase64);
  const otherSha256 = fingerprintSHA256(Buffer.alloc(64, 8).toString('base64'));

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-known-hosts-'));
    svc = new KnownHostsService(null, dir);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function presented(status = 'HOST_KEY_UNKNOWN') {
    return {
      status,
      details: {
        host: '10.0.0.5',
        port: 22,
        keyType: 'ssh-ed25519',
        base64: keyBase64,
        sha256,
        md5: 'aa:bb:cc',
      },
    };
  }

  function makeTools(probe) {
    return createKnownHostsTools(async () => MASTER_KEY, {
      probe,
      getService: () => svc,
      resolveConfig: async () => ({ host: '10.0.0.5', port: 22, username: 'root' }),
    });
  }

  function tool(tools, name) {
    return tools.find((entry) => entry.name === name);
  }

  it('lists pinned host keys', async () => {
    svc.add({ host: '10.0.0.5', port: 22, keyType: 'ssh-ed25519', base64: keyBase64, comment: 'test' });
    const entry = tool(makeTools(async () => presented()), 'yaet_known_hosts');
    const result = await entry.handler({ action: 'list' });
    assert.equal(result.ok, true);
    assert.equal(result.total, 1);
    assert.equal(result.entries[0].host, '10.0.0.5');
    assert.equal(result.entries[0].sha256, sha256);
  });

  it('probe returns the presented key without storing it', async () => {
    const entry = tool(makeTools(async () => presented()), 'yaet_known_hosts');
    const result = await entry.handler({ action: 'probe', profileId: 'p1' });
    assert.equal(result.ok, true);
    assert.equal(result.status, 'UNKNOWN');
    assert.equal(result.sha256, sha256);
    assert.equal(svc.list().length, 0);
  });

  it('pin stores only an exactly matching fingerprint', async () => {
    const entry = tool(makeTools(async () => presented()), 'yaet_known_hosts');
    const result = await entry.handler({
      action: 'pin',
      profileId: 'p1',
      fingerprint: sha256,
      comment: 'confirmed',
    });
    assert.equal(result.ok, true);
    assert.equal(result.status, 'PINNED');
    assert.equal(svc.list().length, 1);
    assert.equal(svc.list()[0].sha256, sha256);
  });

  it('pin treats fingerprint case as significant', async () => {
    const entry = tool(makeTools(async () => presented()), 'yaet_known_hosts');
    const result = await entry.handler({
      action: 'pin',
      profileId: 'p1',
      fingerprint: sha256.toLowerCase(),
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'FINGERPRINT_MISMATCH');
    assert.equal(svc.list().length, 0);
  });

  it('pin refuses a fingerprint mismatch', async () => {
    const entry = tool(makeTools(async () => presented()), 'yaet_known_hosts');
    const result = await entry.handler({
      action: 'pin',
      profileId: 'p1',
      fingerprint: otherSha256,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'FINGERPRINT_MISMATCH');
    assert.equal(svc.list().length, 0);
  });

  it('pin reports an already-pinned matching key', async () => {
    svc.add({ host: '10.0.0.5', port: 22, keyType: 'ssh-ed25519', base64: keyBase64 });
    const match = presented('MATCH');
    match.entries = svc.list();
    const entry = tool(makeTools(async () => match), 'yaet_known_hosts');
    const result = await entry.handler({ action: 'pin', profileId: 'p1', fingerprint: sha256 });
    assert.equal(result.ok, true);
    assert.equal(result.status, 'ALREADY_PINNED');
  });

  it('rejects unknown actions', async () => {
    const entry = tool(makeTools(async () => presented()), 'yaet_known_hosts');
    const result = await entry.handler({ action: 'delete' });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'UNKNOWN_ACTION');
  });
});

describe('MCP SCP tool contract', () => {
  let home;
  let prevHome;
  // A real fixture profile, not manual host/username: every case below resolves
  // credentials through the same path production uses. Only the explorer itself
  // is faked (that is the transport, not the credential rule).
  const profile = { profileId: 'p-scp' };
  const scpTools = (factory = () => fakeExplorer()) => createSCPTools(
    async () => MASTER_KEY,
    () => factory(),
  );

  beforeEach(() => {
    prevHome = process.env.YAET_HOME;
    const [profileEntry, secretEntry] = sshFixture('p-scp', 'scp-fixture', { host: 'example.com', login: 'tester' });
    home = makeProfileHome([profileEntry], [secretEntry]);
    process.env.YAET_HOME = home;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.YAET_HOME;
    else process.env.YAET_HOME = prevHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  function fakeExplorer(initial = {}) {
    const dirs = new Set(initial.dirs || ['/']);
    const files = new Map(Object.entries(initial.files || {}));
    const modes = new Map(Object.entries(initial.modes || {}));
    const exclusiveRace = new Set(initial.exclusiveRace || []);

    function renameUnderPrefix(source, target) {
      const sourceFiles = [...files.entries()].filter(([path]) => path === source || path.startsWith(`${source}/`));
      const sourceDirs = [...dirs].filter((path) => path === source || path.startsWith(`${source}/`));
      const sourceModes = [...modes.entries()].filter(([path]) => path === source || path.startsWith(`${source}/`));

      for (const [path, content] of sourceFiles) {
        files.delete(path);
        files.set(target + path.slice(source.length), content);
      }
      for (const path of sourceDirs) {
        dirs.delete(path);
        dirs.add(target + path.slice(source.length));
      }
      for (const [path, mode] of sourceModes) {
        modes.delete(path);
        modes.set(target + path.slice(source.length), mode);
      }
    }

    const explorer = {
      dirs,
      files,
      modes,
      async listFiles(dir) {
        const entries = [];
        for (const [filePath, content] of files.entries()) {
          if (remoteParentDir(filePath) === dir) {
            entries.push({
              name: remoteBaseName(filePath),
              type: 'file',
              size: Buffer.byteLength(String(content), 'utf-8'),
              dateModified: 0,
            });
          }
        }
        return { files: entries };
      },
      async stat(filePath) {
        const isDirectory = dirs.has(filePath);
        const isFile = files.has(filePath);
        if (isFile) {
          return {
            size: Buffer.byteLength(String(files.get(filePath)), 'utf-8'),
            isDirectory: false,
            mode: modes.get(filePath) ?? 0o644,
          };
        }
        if (isDirectory) {
          return { size: 0, isDirectory: true, mode: modes.get(filePath) ?? 0o755 };
        }
        throw new Error(`not found: ${filePath}`);
      },
      async readFileRange(filePath, opts = {}) {
        const content = files.get(filePath);
        if (content == null) throw new Error(`not found: ${filePath}`);

        const buffer = Buffer.from(String(content), 'utf-8');
        const totalBytes = buffer.length;
        const offset = Math.max(0, Number(opts.offset) || 0);
        const start = Math.min(offset, totalBytes);
        const requestedLimit = Number(opts.limit);
        const end = Number.isFinite(requestedLimit)
          ? Math.min(totalBytes, start + Math.max(0, requestedLimit))
          : totalBytes;

        return { buffer: buffer.subarray(start, end), totalBytes, offset: start };
      },
      async writeFile(filePath, buffer, options = {}) {
        if (options.exclusive && exclusiveRace.has(filePath)) {
          const err = new Error('file exists');
          err.code = 'EEXIST';
          throw err;
        }
        files.set(filePath, Buffer.isBuffer(buffer) ? buffer.toString('utf-8') : String(buffer));
        return { path: filePath };
      },
      async deleteFiles(dir, items) {
        for (const item of items) files.delete(joinRemote(dir, item.name));
        return { files: [] };
      },
      async renamePath(source, target) {
        if (files.has(target) || dirs.has(target)) {
          const err = new Error(`target exists: ${target}`);
          err.code = 'EEXIST';
          throw err;
        }
        if (!files.has(source) && !dirs.has(source)) {
          throw new Error(`source not found: ${source}`);
        }
        renameUnderPrefix(source, target);
        return { source, target };
      },
      async createDirectory(path, recursive = true) {
        if (files.has(path)) {
          const err = new Error(`not a directory: ${path}`);
          err.code = 'ENOTDIR';
          throw err;
        }
        if (dirs.has(path)) return { path, created: false };

        if (!recursive) {
          const parent = remoteParentDir(path);
          if (!dirs.has(parent)) {
            const err = new Error(`parent not found: ${parent}`);
            err.code = 'ENOENT';
            throw err;
          }
          dirs.add(path);
          return { path, created: true };
        }

        const parts = normalizeRemotePath(path).split('/').filter(Boolean);
        let current = '/';
        for (const part of parts) {
          current = joinRemote(current, part);
          if (files.has(current)) {
            const err = new Error(`not a directory: ${current}`);
            err.code = 'ENOTDIR';
            throw err;
          }
          dirs.add(current);
        }
        return { path, created: true };
      },
      async chmodFile(path, mode) {
        if (!files.has(path) && !dirs.has(path)) throw new Error(`not found: ${path}`);
        modes.set(path, mode);
        return { path, mode: mode.toString(8).padStart(4, '0') };
      },
    };
    return explorer;
  }

  function tool(tools, name) {
    return tools.find((entry) => entry.name === name);
  }

  it('SCP tools expose profileId', () => {
    const tools = scpTools(() => fakeExplorer());
    for (const entry of tools) {
      assert.equal(entry.inputSchema.properties.profileId.type, 'string');
      assert.match(entry.description, /profileId/);
    }
  });

  it('makeExplorer instantiates the production class AND an injected factory', () => {
    // Regression: production passes the ScpFileExplorer class, which must get `new`.
    // Calling it bare throws "Class constructor … cannot be invoked without 'new'"
    // at handler time — invisible to tests that all inject a factory.
    const { makeExplorer } = require('../../runtime/tools/shared/scp');
    const { ScpFileExplorer } = require('../../../../plugins/scp-file-explorer/backend/scp');
    const built = makeExplorer(ScpFileExplorer, null, { host: '127.0.0.1', username: 'u' });
    assert.ok(built instanceof ScpFileExplorer, 'real class must be constructed with new');

    class Fake { constructor(log, config) { this.log = log; this.config = config; } }
    const viaClass = makeExplorer(Fake, 'L', { host: 'h' });
    assert.ok(viaClass instanceof Fake);
    assert.equal(viaClass.config.host, 'h');
    const viaFactory = makeExplorer(() => new Fake('L', { host: 'h' }), 'L', {});
    assert.ok(viaFactory instanceof Fake);
  });

  it('default wiring (no injected factory) does not throw on construction', async () => {
    // Guards the same regression end-to-end: the tool must fail with a transport
    // error, never a TypeError from `new`-less class invocation.
    // No explorer injected here on purpose: this guard is about the real
    // ScpFileExplorer construction path (the `new`-less class regression).
    const entry = tool(createSCPTools(async () => MASTER_KEY), 'scp_list_files');
    const result = await entry.handler({ profileName: 'nope-does-not-exist', path: '/' }).catch((e) => ({ ok: false, error: e.message }));
    assert.equal(result.ok, false);
    assert.doesNotMatch(result.error || '', /without 'new'/);
  });

  it('resolves the connection from the profile, not from the arguments', async () => {
    // The point of #304: the tool must reach the fixture profile's host/login
    // through the encrypted store. Asserting on the config the explorer receives
    // is the only way to see that, since the transport itself is faked.
    const seen = [];
    // createExplorer is called as (log, config)
    const tools = createSCPTools(async () => MASTER_KEY, (_log, config) => {
      seen.push(config);
      return fakeExplorer({ dirs: ['/'], files: {} });
    });
    const result = await tool(tools, 'scp_list_files').handler({ ...profile, path: '/' });
    assert.equal(result.ok, true);
    const config = seen.at(-1);
    assert.ok(config, 'explorer must be constructed with a resolved config');
    assert.equal(config.host, 'example.com');
    assert.equal(config.username, 'tester');
    assert.equal(config.profileId, 'p-scp');
    // and a host smuggled in next to the profile is refused outright, not ignored
    const smuggled = await tool(tools, 'scp_list_files')
      .handler({ ...profile, path: '/', host: 'evil.example' })
      .catch((err) => ({ ok: false, code: err.code }));
    assert.equal(smuggled.ok, false);
    assert.equal(smuggled.code, 'MANUAL_CREDENTIALS_FORBIDDEN');
    assert.equal(seen.at(-1).host, 'example.com', 'the refused call must not build an explorer');
  });

  it('scp_list_files defaults to / and returns ok envelope', async () => {
    const explorer = fakeExplorer({ dirs: ['/'], files: { '/hello.txt': 'hi' } });
    const entry = tool(scpTools(() => explorer), 'scp_list_files');
    const result = await entry.handler({ ...profile });
    assert.equal(result.ok, true);
    assert.equal(result.path, '/');
    assert.equal(result.total, 1);
    assert.deepEqual(result.files[0], { name: 'hello.txt', type: 'file', size: 2, dateModified: 0 });
  });

  it('scp_write_file rejects non-absolute remote paths', async () => {
    const explorer = fakeExplorer();
    const entry = tool(scpTools(() => explorer), 'scp_write_file');
    const result = await entry.handler({ ...profile, path: 'tmp/a.txt', content: 'abc' });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'PATH_NOT_ABSOLUTE');
    assert.match(result.error, /must start with \//);
  });

  it('scp_write_file rejects missing parents before writing', async () => {
    const explorer = fakeExplorer();
    const entry = tool(scpTools(() => explorer), 'scp_write_file');
    const result = await entry.handler({ ...profile, path: '/tmp/a.txt', content: 'abc' });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'PARENT_NOT_FOUND');
    assert.equal(explorer.files.has('/tmp/a.txt'), false);
  });

  it('scp_write_file fails for existing files unless overwrite is true', async () => {
    const explorer = fakeExplorer({ dirs: ['/', '/tmp'], files: { '/tmp/a.txt': 'old' } });
    const entry = tool(scpTools(() => explorer), 'scp_write_file');
    const result = await entry.handler({ ...profile, path: '/tmp/a.txt', content: 'new' });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'FILE_EXISTS');
    assert.equal(result.path, '/tmp/a.txt');
    assert.match(result.hint, /overwrite:true/);
    assert.equal(explorer.files.get('/tmp/a.txt'), 'old');
  });

  it('scp_write_file maps an exclusive-create race to FILE_EXISTS', async () => {
    const explorer = fakeExplorer({
      dirs: ['/', '/tmp'],
      exclusiveRace: ['/tmp/race.txt'],
    });
    const entry = tool(scpTools(() => explorer), 'scp_write_file');
    const result = await entry.handler({ ...profile, path: '/tmp/race.txt', content: 'new' });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'FILE_EXISTS');
    assert.equal(result.path, '/tmp/race.txt');
    assert.equal(explorer.files.has('/tmp/race.txt'), false);
  });

  it('scp_write_file overwrites when overwrite is true', async () => {
    const explorer = fakeExplorer({ dirs: ['/', '/tmp'], files: { '/tmp/a.txt': 'old' } });
    const entry = tool(scpTools(() => explorer), 'scp_write_file');
    const result = await entry.handler({ ...profile, path: '/tmp/a.txt', content: 'new', overwrite: true });
    assert.deepEqual(result, {
      ok: true,
      path: '/tmp/a.txt',
      parent: '/tmp',
      name: 'a.txt',
      bytesWritten: 3,
      overwritten: true,
    });
    assert.equal(explorer.files.get('/tmp/a.txt'), 'new');
  });

  it('scp_write_file creates new files and reports bytesWritten', async () => {
    const explorer = fakeExplorer({ dirs: ['/', '/tmp'] });
    const entry = tool(scpTools(() => explorer), 'scp_write_file');
    const result = await entry.handler({ ...profile, path: '/tmp/新.txt', content: '中文' });
    assert.equal(result.ok, true);
    assert.equal(result.bytesWritten, 6);
    assert.equal(result.overwritten, false);
    assert.equal(explorer.files.get('/tmp/新.txt'), '中文');
  });

  it('scp_write_file requires content', async () => {
    const explorer = fakeExplorer({ dirs: ['/', '/tmp'] });
    const entry = tool(scpTools(() => explorer), 'scp_write_file');
    const result = await entry.handler({ ...profile, path: '/tmp/a.txt' });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'CONTENT_REQUIRED');
  });

  it('scp_read_file returns byte ranges with ok envelope', async () => {
    const explorer = fakeExplorer({ dirs: ['/'], files: { '/a.txt': 'line-1' } });
    const entry = tool(scpTools(() => explorer), 'scp_read_file');
    const result = await entry.handler({ ...profile, path: '/a.txt', offset: 0, limit: 3 });
    assert.equal(result.ok, true);
    assert.equal(result.content, 'lin');
    assert.equal(result.bytesRead, 3);
    assert.equal(result.totalBytes, 6);
    assert.equal(result.truncated, true);
    assert.match(result.hint, /offset=3/);
  });

  it('scp_read_file detects a NUL byte before the requested offset', async () => {
    const explorer = fakeExplorer({ dirs: ['/'], files: { '/b.bin': '\0abcdef' } });
    const entry = tool(scpTools(() => explorer), 'scp_read_file');
    const result = await entry.handler({ ...profile, path: '/b.bin', offset: 1, limit: 3 });
    assert.equal(result.ok, true);
    assert.equal(result.binary, true);
    assert.equal(result.content, undefined);
  });

  it('scp_read_file rejects missing files and directories with structured failures', async () => {
    const explorer = fakeExplorer({ dirs: ['/tmp'] });
    const entry = tool(scpTools(() => explorer), 'scp_read_file');
    const missing = await entry.handler({ ...profile, path: '/tmp/a.txt' });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'PATH_NOT_FOUND');

    const directory = await entry.handler({ ...profile, path: '/tmp' });
    assert.equal(directory.ok, false);
    assert.equal(directory.code, 'PATH_IS_DIRECTORY');
  });

  it('scp_delete_file deletes full remote paths and returns metadata', async () => {
    const explorer = fakeExplorer({ dirs: ['/', '/tmp'], files: { '/tmp/a.txt': 'old' } });
    const entry = tool(scpTools(() => explorer), 'scp_delete_file');
    const result = await entry.handler({ ...profile, path: '/tmp/a.txt' });
    assert.deepEqual(result, {
      ok: true,
      deleted: { path: '/tmp/a.txt', parent: '/tmp', name: 'a.txt' },
    });
    assert.equal(explorer.files.has('/tmp/a.txt'), false);
  });

  it('scp_delete_file supports legacy directory plus name calls', async () => {
    const explorer = fakeExplorer({ dirs: ['/', '/tmp'], files: { '/tmp/a.txt': 'old' } });
    const entry = tool(scpTools(() => explorer), 'scp_delete_file');
    const result = await entry.handler({ ...profile, path: '/tmp', name: 'a.txt' });
    assert.equal(result.ok, true);
    assert.equal(result.deleted.path, '/tmp/a.txt');
    assert.equal(explorer.files.has('/tmp/a.txt'), false);
  });

  it('scp_delete_file rejects traversal in the legacy name field', async () => {
    const explorer = fakeExplorer({ dirs: ['/', '/tmp'], files: { '/tmp/a.txt': 'old' } });
    const entry = tool(scpTools(() => explorer), 'scp_delete_file');
    for (const name of ['../etc/passwd', '..', '.', 'a/b', 'a\\b']) {
      const result = await entry.handler({ ...profile, path: '/tmp', name });
      assert.equal(result.ok, false, `name ${JSON.stringify(name)} must be rejected`);
      assert.equal(result.code, 'NAME_INVALID');
    }
    assert.equal(explorer.files.has('/tmp/a.txt'), true, 'nothing should be deleted');
  });

  it('scp_delete_file rejects missing files and directories', async () => {
    const explorer = fakeExplorer({ dirs: ['/tmp'] });
    const entry = tool(scpTools(() => explorer), 'scp_delete_file');
    const missing = await entry.handler({ ...profile, path: '/tmp/a.txt' });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'PATH_NOT_FOUND');

    const directory = await entry.handler({ ...profile, path: '/tmp' });
    assert.equal(directory.ok, false);
    assert.equal(directory.code, 'PATH_IS_DIRECTORY');
  });

  it('scp_stat returns structured file metadata', async () => {
    const explorer = fakeExplorer({ dirs: ['/'], files: { '/hello.txt': 'hi' } });
    const entry = tool(scpTools(() => explorer), 'scp_stat');
    const result = await entry.handler({ ...profile, path: '/hello.txt' });
    assert.equal(result.ok, true);
    assert.equal(result.file.path, '/hello.txt');
    assert.equal(result.file.type, 'file');
    assert.equal(result.file.size, 2);
    assert.equal(result.file.mode, 0o644);
    assert.equal(result.file.isDirectory, false);
    assert.equal(result.file.isFile, true);
  });

  it('scp_stat rejects missing paths with PATH_NOT_FOUND', async () => {
    const explorer = fakeExplorer();
    const entry = tool(scpTools(() => explorer), 'scp_stat');
    const result = await entry.handler({ ...profile, path: '/missing.txt' });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'PATH_NOT_FOUND');
    assert.equal(result.path, '/missing.txt');
  });

  it('scp_rename moves files and directories with newName or target', async () => {
    const explorer = fakeExplorer({ dirs: ['/', '/tmp', '/etc'], files: { '/tmp/a.txt': 'old' } });
    const entry = tool(scpTools(() => explorer), 'scp_rename');
    const result = await entry.handler({ ...profile, source: '/tmp/a.txt', newName: 'b.txt' });
    assert.deepEqual(result, {
      ok: true,
      source: '/tmp/a.txt',
      target: '/tmp/b.txt',
      targetParent: '/tmp',
      targetName: 'b.txt',
      movedAcrossDirectories: false,
    });
    assert.equal(explorer.files.get('/tmp/b.txt'), 'old');
    assert.equal(explorer.files.has('/tmp/a.txt'), false);

    const moved = await entry.handler({ ...profile, source: '/tmp/b.txt', target: '/etc/c.txt' });
    assert.equal(moved.ok, true);
    assert.equal(moved.target, '/etc/c.txt');
    assert.equal(moved.movedAcrossDirectories, true);
    assert.equal(explorer.files.get('/etc/c.txt'), 'old');
  });

  it('scp_rename rejects invalid target inputs and existing targets', async () => {
    const explorer = fakeExplorer({ dirs: ['/', '/tmp'], files: { '/tmp/a.txt': 'old', '/tmp/b.txt': 'target' } });
    const entry = tool(scpTools(() => explorer), 'scp_rename');

    const same = await entry.handler({ ...profile, source: '/tmp/a.txt', target: '/tmp/a.txt' });
    assert.equal(same.ok, false);
    assert.equal(same.code, 'TARGET_SAME_AS_SOURCE');

    const invalidName = await entry.handler({ ...profile, source: '/tmp/a.txt', newName: 'nested/b.txt' });
    assert.equal(invalidName.ok, false);
    assert.equal(invalidName.code, 'NAME_INVALID');

    const targetExists = await entry.handler({ ...profile, source: '/tmp/a.txt', newName: 'b.txt' });
    assert.equal(targetExists.ok, false);
    assert.equal(targetExists.code, 'TARGET_EXISTS');
    assert.match(targetExists.hint, /does not overwrite/);
  });

  it('scp_mkdir creates nested directories and is idempotent', async () => {
    const explorer = fakeExplorer({ dirs: ['/'] });
    const entry = tool(scpTools(() => explorer), 'scp_mkdir');
    const created = await entry.handler({ ...profile, path: '/tmp/deep/dir' });
    assert.deepEqual(created, {
      ok: true,
      path: '/tmp/deep/dir',
      parent: '/tmp/deep',
      name: 'dir',
      created: true,
    });
    assert.ok(explorer.dirs.has('/tmp'));
    assert.ok(explorer.dirs.has('/tmp/deep'));

    const again = await entry.handler({ ...profile, path: '/tmp/deep/dir' });
    assert.equal(again.ok, true);
    assert.equal(again.created, false);
  });

  it('scp_mkdir rejects root and reports mkdir failures structurally', async () => {
    const explorer = fakeExplorer({ dirs: ['/'], files: { '/tmp': 'blocker' } });
    const entry = tool(scpTools(() => explorer), 'scp_mkdir');

    const root = await entry.handler({ ...profile, path: '/' });
    assert.equal(root.ok, false);
    assert.equal(root.code, 'PATH_IS_ROOT');

    const blocked = await entry.handler({ ...profile, path: '/tmp/deep' });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'MKDIR_FAILED');
    assert.match(blocked.hint, /not a directory/);
  });

  it('scp_chmod applies whitelisted modes and rejects unsafe modes', async () => {
    const explorer = fakeExplorer({ dirs: ['/', '/tmp'], files: { '/tmp/script.sh': 'run' }, modes: { '/tmp/script.sh': 0o755 } });
    const entry = tool(scpTools(() => explorer), 'scp_chmod');

    const applied = await entry.handler({ ...profile, path: '/tmp/script.sh', mode: '0600' });
    assert.equal(applied.ok, true);
    assert.equal(applied.mode, '600');
    assert.equal(explorer.modes.get('/tmp/script.sh'), 0o600);
    assert.equal(applied.file.mode, 0o600);

    const unsafe = await entry.handler({ ...profile, path: '/tmp/script.sh', mode: '777' });
    assert.equal(unsafe.ok, false);
    assert.equal(unsafe.code, 'CHMOD_MODE_NOT_ALLOWED');
    assert.deepEqual(unsafe.allowed, [
      '400', '444', '500', '550', '555',
      '600', '640', '644', '660', '664',
      '700', '750', '755', '770', '775',
    ]);
  });

  it('scp_chmod rejects invalid, missing, and missing-mode inputs', async () => {
    const explorer = fakeExplorer({ dirs: ['/'] });
    const entry = tool(scpTools(() => explorer), 'scp_chmod');

    const invalid = await entry.handler({ ...profile, path: '/tmp/a.txt', mode: '888' });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.code, 'CHMOD_MODE_INVALID');

    const missingMode = await entry.handler({ ...profile, path: '/tmp/a.txt' });
    assert.equal(missingMode.ok, false);
    assert.equal(missingMode.code, 'MODE_REQUIRED');

    const missingPath = await entry.handler({ ...profile, path: '/missing.txt', mode: '644' });
    assert.equal(missingPath.ok, false);
    assert.equal(missingPath.code, 'PATH_NOT_FOUND');
  });
});

describe('MCP disk spill (capture:"disk")', () => {
  const { createLocalTools } = require('../../runtime/tools/shared/local');

  function entry(tools, name) {
    const found = tools.find((item) => item.name === name);
    assert.ok(found, `${name} tool should exist`);
    return found;
  }

  it('local_execute capture:"disk" returns an outputId that exec_read pages', async () => {
    const local = entry(createLocalTools(), 'local_execute').handler;
    const read = entry(createExecTools(), 'exec_read').handler;

    const result = await local({
      command: 'yes abcdefgh | head -c 300000',
      capture: 'disk',
      timeoutSeconds: 20,
    });

    assert.equal(result.ok, true);
    assert.equal(result.truncated, true, 'in-memory copy is capped');
    assert.equal(result.totalBytes, 300000);
    assert.ok(result.outputId, 'result must carry an outputId');
    assert.match(result.hint, /exec_read/);

    const head = await read({ outputId: result.outputId, offset: 0, limitBytes: 8 });
    assert.equal(head.ok, true);
    assert.equal(head.content, 'abcdefgh');
    assert.equal(head.totalBytes, 300000);

    const tail = await read({ outputId: result.outputId, offset: 299991, limitBytes: 9 });
    assert.equal(tail.bytesRead, 9);
    assert.equal(tail.truncated, false);
  });

  it('default capture mode does not spill', async () => {
    const local = entry(createLocalTools(), 'local_execute').handler;
    const result = await local({ command: 'yes q | head -c 200000' });
    assert.equal(result.truncated, true);
    assert.equal(result.outputId, undefined, 'truncate mode must not create a spill file');
  });

  it('exec_read refuses a request with neither pid nor outputId', async () => {
    const read = entry(createExecTools(), 'exec_read').handler;
    const result = await read({});
    assert.equal(result.ok, false);
    assert.equal(result.code, 'READ_TARGET_REQUIRED');
  });

  it('exec_read reports an unknown outputId', async () => {
    const read = entry(createExecTools(), 'exec_read').handler;
    const result = await read({ outputId: 'out_nope' });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'OUTPUT_NOT_FOUND');
  });
});


describe('MCP detached exec tools', () => {
  function execTool(tools, name) {
    const entry = tools.find((tool) => tool.name === name);
    assert.ok(entry, `${name} tool should exist`);
    return entry;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function waitForExecStatus(read, pid, status, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
      last = await read({ pid });
      if (last.status === status) return last;
      await sleep(25);
    }
    throw new Error(`timed out waiting for exec status ${status}; last=${JSON.stringify(last)}`);
  }

  async function waitForExecStdout(read, pid, expected, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
      last = await read({ pid });
      if (last.stdout === expected) return last;
      await sleep(25);
    }
    throw new Error(`timed out waiting for exec stdout ${JSON.stringify(expected)}; last=${JSON.stringify(last)}`);
  }

  it('registers exec_detach, exec_read and exec_kill schemas', () => {
    const tools = createExecTools();

    const detach = execTool(tools, 'exec_detach');
    assert.equal(detach.inputSchema.additionalProperties, false);
    assert.deepEqual(detach.inputSchema.required, ['command']);
    assert.deepEqual(Object.keys(detach.inputSchema.properties), ['command', 'cwd', 'env']);
    assert.match(detach.description, /exec_kill/);

    const read = execTool(tools, 'exec_read');
    assert.equal(read.inputSchema.additionalProperties, false);
    // pid and outputId are alternatives: required is empty, the handler validates.
    assert.deepEqual(read.inputSchema.required, []);
    assert.deepEqual(Object.keys(read.inputSchema.properties), ['pid', 'outputId', 'stream', 'offset', 'limitBytes']);
    assert.deepEqual(read.inputSchema.properties.stream.enum, ['stdout', 'stderr']);
    assert.match(read.description, /outputId/);

    const kill = execTool(tools, 'exec_kill');
    assert.equal(kill.inputSchema.additionalProperties, false);
    assert.deepEqual(kill.inputSchema.required, ['pid']);
    assert.deepEqual(Object.keys(kill.inputSchema.properties), ['pid', 'timeoutSeconds']);
  });

  it('detaches a local process, pages captured stdout, and refuses untracked pids', async () => {
    const tools = createExecTools();
    const detach = execTool(tools, 'exec_detach').handler;
    const read = execTool(tools, 'exec_read').handler;
    const kill = execTool(tools, 'exec_kill').handler;

    const started = await detach({ command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('abcdefghijklmnopqrstuvwxyz')"` });
    assert.equal(started.ok, true);
    assert.equal(started.status, 'running');
    assert.ok(Number.isInteger(started.pid));
    assert.equal(started.exitCode, null);
    assert.match(started.stdoutPath, /yaet-mcp-exec/);
    assert.match(started.hint, /exec_read/);

    const finished = await waitForExecStatus(read, started.pid, 'exited');
    assert.equal(finished.ok, true);
    assert.equal(finished.exitCode, 0);
    assert.equal(finished.status, 'exited');

    const first = await read({ pid: started.pid, stream: 'stdout', offset: 0, limitBytes: 5 });
    assert.equal(first.ok, true);
    assert.equal(first.stdout, 'abcde');
    assert.equal(first.offset, 0);
    assert.equal(first.nextOffset, 5);
    assert.equal(first.eof, false);
    assert.equal(first.truncated, true);
    assert.equal(first.totalBytes, 26);

    const second = await read({ pid: started.pid, stream: 'stdout', offset: 5, limitBytes: 5 });
    assert.equal(second.stdout, 'fghij');
    assert.equal(second.nextOffset, 10);
    assert.equal(second.eof, false);

    const end = await read({ pid: started.pid, stream: 'stdout', offset: 26 });
    assert.equal(end.stdout, '');
    assert.equal(end.nextOffset, 26);
    assert.equal(end.eof, true);

    const unknownRead = await read({ pid: 987654321 });
    assert.equal(unknownRead.ok, false);
    assert.equal(unknownRead.code, 'PID_NOT_TRACKED');

    const unknownKill = await kill({ pid: 987654321 });
    assert.equal(unknownKill.ok, false);
    assert.equal(unknownKill.code, 'PID_NOT_TRACKED');

    const alreadyExited = await kill({ pid: started.pid });
    assert.equal(alreadyExited.ok, true);
    assert.equal(alreadyExited.status, 'exited');
    assert.equal(alreadyExited.killed, false);
  });

  it('records nonzero local exit codes in detached results', async () => {
    const tools = createExecTools();
    const detach = execTool(tools, 'exec_detach').handler;
    const read = execTool(tools, 'exec_read').handler;
    const started = await detach({
      command: `${JSON.stringify(process.execPath)} -e "process.exit(7)"`,
    });

    const finished = await waitForExecStatus(read, started.pid, 'exited');
    assert.equal(finished.ok, true);
    assert.equal(finished.exitCode, 7);
  });

  it('kills tracked detached processes and only tracked processes', async () => {
    const tools = createExecTools();
    const detach = execTool(tools, 'exec_detach').handler;
    const read = execTool(tools, 'exec_read').handler;
    const kill = execTool(tools, 'exec_kill').handler;

    const started = await detach({
      command: `${JSON.stringify(process.execPath)} -e "process.stdout.write('hi'); setTimeout(() => {}, 30000);"`,
    });

    try {
      const ready = await waitForExecStdout(read, started.pid, 'hi');
      assert.equal(ready.ok, true);
      assert.equal(ready.status, 'running');
      assert.equal(ready.exitCode, null);

      const killed = await kill({ pid: started.pid, timeoutSeconds: 1 });
      assert.equal(killed.ok, true);
      assert.equal(killed.pid, started.pid);
      assert.equal(killed.status, 'exited');
      assert.equal(killed.signal, 'SIGTERM');
      assert.equal(killed.killed, true);

      const after = await read({ pid: started.pid });
      assert.equal(after.status, 'exited');
      assert.equal(after.stdout, 'hi');
    } finally {
      await kill({ pid: started.pid, timeoutSeconds: 1 });
    }
  });

  it('refuses to start more than maxRunningJobs concurrent background jobs', async () => {
    const tools = createExecTools({ maxRunningJobs: 1 });
    const detach = execTool(tools, 'exec_detach').handler;
    const kill = execTool(tools, 'exec_kill').handler;

    const first = await detach({
      command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 30000)"`,
    });
    assert.equal(first.ok, true);
    try {
      const second = await detach({
        command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 30000)"`,
      });
      assert.equal(second.ok, false);
      assert.equal(second.code, 'TOO_MANY_RUNNING');
      assert.equal(second.running, 1);
      assert.equal(second.maxRunningJobs, 1);
    } finally {
      await kill({ pid: first.pid, timeoutSeconds: 1 });
    }
  });

  it('removes captured output directories when cleaning up tracked jobs', async () => {
    const tools = createExecTools();
    const detach = execTool(tools, 'exec_detach').handler;
    const kill = execTool(tools, 'exec_kill').handler;

    const started = await detach({
      command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 30000)"`,
    });
    const outputDir = path.dirname(started.stdoutPath);
    assert.ok(fs.existsSync(outputDir));
    try {
      execDetached._private.cleanupAllOutputDirs();
      assert.equal(fs.existsSync(outputDir), false);
    } finally {
      await kill({ pid: started.pid, timeoutSeconds: 1 });
    }
  });
});

describe('MCP declarative policy (#278)', () => {
  let home;
  let prevHome;

  beforeEach(() => {
    prevHome = process.env.YAET_HOME;
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-mcp-policy-'));
    process.env.YAET_HOME = home;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.YAET_HOME;
    else process.env.YAET_HOME = prevHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  async function policyServer(policy) {
    const dir = path.join(home, '.yaet');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'policy.json'), JSON.stringify(policy), 'utf8');
    const store = new PolicyStore({ log: { warn() {}, error() {} } });
    await store.load();
    const server = makeServer();
    Object.assign(server.policyContext, policyContextFor(store));
    return server;
  }

  it('a user rule in policy.json denies through the protocol surface', async () => {
    // The headless entries used to run the builtin table only, so a rule the
    // file declared was silently not applied to MCP at all.
    const server = await policyServer({
      schemaVersion: 1,
      rules: [{ id: 'no-local-exec', source: 'user', when: { verb: 'exec' }, decision: 'deny', reason: 'file says no' }],
    });
    const res = await server.handleRequest({
      id: 1,
      method: 'tools/call',
      params: { name: 'local_execute', arguments: { command: 'echo hi' } },
    });
    assert.equal(res.result.isError, true);
    const body = JSON.parse(res.result.content[0].text);
    assert.equal(body.code, 'POLICY_DENIED');
    assert.match(body.error, /file says no/);
  });

  it('a builtin entry may be retuned but not removed', async () => {
    const server = await policyServer({
      schemaVersion: 1,
      rules: [{ id: 'deny-exec-dangerous-command', source: 'builtin', when: { verb: 'exec' }, decision: 'allow' }],
    });
    assert.ok(server.policyContext.rules.some((rule) => rule.id === 'deny-exec-dangerous-command'));
    const res = await server.handleRequest({
      id: 1,
      method: 'tools/call',
      params: { name: 'local_execute', arguments: { command: 'rm -rf /tmp/x' } },
    });
    // The entry still exists (retuned to allow above), so this is about presence,
    // not about the verdict: a deleted rule could not be seen here at all.
    assert.ok(server.policyContext.rules.length >= 1);
    assert.ok(res.result, 'the dispatch still answers');
  });

  it('no policy.json keeps the builtin table and a safe headless default', async () => {
    const store = new PolicyStore({ log: { warn() {}, error() {} } });
    await store.load();
    const server = makeServer();
    Object.assign(server.policyContext, policyContextFor(store));
    assert.equal(server.policyContext.env.policyDefaults.headless, 'deny');
    // nothing is auto-allowed through the headless guardrail
    const res = await server.handleRequest({
      id: 1,
      method: 'tools/call',
      params: { name: 'local_execute', arguments: { command: 'rm -rf /tmp/x' } },
    });
    assert.equal(res.result.isError, true);
    assert.equal(JSON.parse(res.result.content[0].text).code, 'POLICY_DENIED');
  });
});
