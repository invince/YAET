/**
 * ACP tool result contract tests.
 * Run: node --test src-protocol/acp/acp.spec.js
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { ACPServer } = require('./server');
const { runSudoCommand } = require('../common/execShared');
const { createTunnelTools } = require('../mcp/tools/tunnel');
const { createSessionAttachTools } = require('../common/sessionAttach');

process.env.YAET_AUDIT_LOG_DISABLE = '1';

describe('ACP tool result contract', () => {
  it('marks ok:false results as tool errors', async () => {
    const server = new ACPServer();
    server.registerTool('fail', 'd', { type: 'object' }, async () => ({
      ok: false, exitCode: null, stdout: '', stderr: 'boom', error: 'boom', truncated: false, totalBytes: 0,
    }));

    const res = await server.handleRequest({
      id: 1, method: 'tools/call', params: { name: 'fail', arguments: {} },
    });
    assert.equal(res.result.isError, true);
    assert.match(res.result.content.text, /"ok": false/);
  });

  it('does not mark nonzero exit codes as tool errors', async () => {
    const server = new ACPServer();
    server.registerTool('nonzero', 'd', { type: 'object' }, async () => ({
      ok: true, exitCode: 7, stdout: 'partial', stderr: '', truncated: false, totalBytes: 7,
    }));

    const res = await server.handleRequest({
      id: 1, method: 'tools/call', params: { name: 'nonzero', arguments: {} },
    });
    assert.equal(res.result.isError, undefined);
    assert.match(res.result.content.text, /"exitCode": 7/);
  });

  it('surfaces thrown error code and candidates as structured data', async () => {
    const server = new ACPServer();
    server.registerTool('throw', 'd', { type: 'object' }, async () => {
      throw Object.assign(new Error('ambiguous profile'), {
        code: 'AMBIGUOUS_PROFILE',
        candidates: [{ id: 'a', name: 'a' }],
      });
    });

    const res = await server.handleRequest({
      id: 1, method: 'tools/call', params: { name: 'throw', arguments: {} },
    });
    assert.equal(res.result.isError, true);
    assert.equal(res.result.structuredContent.code, 'AMBIGUOUS_PROFILE');
    assert.deepEqual(res.result.data.candidates, [{ id: 'a', name: 'a' }]);
  });
});

describe('ACP tunnel tool parity', () => {
  function registerTunnelTools(server, service) {
    for (const tool of createTunnelTools(service)) {
      server.registerTool(tool.name, tool.description, tool.inputSchema, tool.handler);
    }
  }

  function tunnelSnapshot(tunnelId, overrides = {}) {
    return {
      tunnelId,
      profileId: 'profile-1',
      profileName: '0 PVE Nuc',
      tunnelName: `tunnel-${tunnelId}`,
      rule: { type: 'local', name: `tunnel-${tunnelId}`, host: '127.0.0.1', localPort: 2222, remotePort: 22 },
      status: 'active',
      error: '',
      bytesUp: 0,
      bytesDown: 0,
      startedAt: 10,
      actualLocalPort: 2222,
      reconnectAttempt: 0,
      ...overrides,
    };
  }

  it('exposes and calls shared tunnel tools through ACP', async () => {
    const service = {
      async list() {
        return [tunnelSnapshot('acp-1')];
      },
      async start(tunnelId) {
        return tunnelSnapshot(tunnelId, { status: 'active' });
      },
      async stop() {
        return true;
      },
    };
    const server = new ACPServer();
    registerTunnelTools(server, service);

    const listTools = await server.handleRequest({ id: 1, method: 'tools/list', params: {} });
    const names = listTools.result.tools.map((tool) => tool.name);
    assert.ok(names.includes('tunnel_list'));
    assert.ok(names.includes('tunnel_open'));
    assert.ok(names.includes('tunnel_close'));

    const list = await server.handleRequest({
      id: 2, method: 'tools/call', params: { name: 'tunnel_list', arguments: { status: 'active' } },
    });
    assert.equal(list.result.isError, undefined);
    const listed = JSON.parse(list.result.content.text);
    assert.equal(listed.ok, true);
    assert.equal(listed.count, 1);
    assert.equal(listed.tunnels[0].tunnelId, 'acp-1');
  });

  it('reports unavailable tunnel runtimes without protocol-specific wording', async () => {
    const server = new ACPServer();
    registerTunnelTools(server, null);

    const listTools = await server.handleRequest({ id: 1, method: 'tools/list', params: {} });
    const names = listTools.result.tools.map((tool) => tool.name);
    assert.ok(names.includes('tunnel_list'));

    const res = await server.handleRequest({
      id: 2, method: 'tools/call', params: { name: 'tunnel_list', arguments: {} },
    });
    assert.equal(res.result.isError, true);
    const parsed = JSON.parse(res.result.content.text);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.code, 'RUNTIME_UNAVAILABLE');
    assert.doesNotMatch(parsed.error, /MCP/);
    assert.doesNotMatch(parsed.hint, /MCP/);
  });
});

describe('ACP session tool parity', () => {
  function registerSessionTools(server, options) {
    for (const tool of createSessionAttachTools(options)) {
      server.registerTool(tool.name, tool.description, tool.inputSchema, tool.handler);
    }
  }

  function fakeTerminal() {
    const terminal = new EventEmitter();
    terminal.connect = async () => { terminal.emit('output', { data: 'hello\n' }); };
    terminal.write = async (data) => {
      terminal.emit('output', { data: `ack:${data}` });
      return true;
    };
    terminal.resize = async () => {};
    terminal.isAlive = () => true;
    terminal.close = async () => {};
    return terminal;
  }

  it('exposes and calls shared session_attach tools through ACP', async () => {
    const server = new ACPServer();
    registerSessionTools(server, {
      log: { info() {}, warn() {}, error() {} },
      getMasterKey: async () => 'master-key',
      createLocalSession: () => fakeTerminal(),
    });

    const listTools = await server.handleRequest({ id: 1, method: 'tools/list', params: {} });
    const names = listTools.result.tools.map((tool) => tool.name);
    for (const name of ['session_attach', 'session_send', 'session_read', 'session_close', 'session_list']) {
      assert.ok(names.includes(name));
    }

    const attach = await server.handleRequest({
      id: 2,
      method: 'tools/call',
      params: { name: 'session_attach', arguments: { target: 'local', waitSeconds: 0 } },
    });
    assert.equal(attach.result.isError, undefined);
    const attached = JSON.parse(attach.result.content.text);
    assert.equal(attached.ok, true);
    assert.equal(attached.target, 'local');
    assert.match(attached.stdout, /hello/);

    const sent = await server.handleRequest({
      id: 3,
      method: 'tools/call',
      params: { name: 'session_send', arguments: { sessionId: attached.sessionId, input: 'ls' } },
    });
    assert.equal(sent.result.isError, undefined);
    const sentResult = JSON.parse(sent.result.content.text);
    assert.match(sentResult.stdout, /ack:ls/);

    const closed = await server.handleRequest({
      id: 4,
      method: 'tools/call',
      params: { name: 'session_close', arguments: { sessionId: attached.sessionId } },
    });
    assert.equal(closed.result.isError, undefined);
    assert.equal(JSON.parse(closed.result.content.text).closed, true);
  });
});

describe('ACP/MCP tool parity', () => {
  const MASTER_KEY = 'test-master-key';
  const silentLog = { info() {}, warn() {}, error() {}, debug() {} };

  function mcpTools() {
    const { MCPServer } = require('../mcp/server');
    const { registerAll } = require('../mcp/setup');
    const server = new MCPServer({ name: 'test', version: '0.0.1' });
    registerAll(server, async () => MASTER_KEY, null, () => ({}));
    return server.tools;
  }

  it('exposes exactly the MCP tool set, with identical schemas and descriptions', () => {
    const { createAcpTools } = require('./tools');
    const mcp = mcpTools();
    const acp = createAcpTools({
      getMasterKey: async () => MASTER_KEY,
      log: silentLog,
      createSshSession: () => ({}),
      createLocalSession: () => ({}),
    });

    assert.deepEqual(
      acp.map((t) => t.name).sort(),
      Array.from(mcp.keys()).sort(),
      'ACP and MCP must expose the same tools',
    );
    for (const tool of acp) {
      const ref = mcp.get(tool.name);
      assert.deepEqual(tool.inputSchema, ref.inputSchema, `inputSchema drift: ${tool.name}`);
      assert.equal(tool.description, ref.description, `description drift: ${tool.name}`);
    }
  });

  it('rejects duplicate tool registrations', () => {
    const { createAcpTools } = require('./tools');
    // createAcpTools validates its own output; a duplicate would mean two
    // factories claim the same name (exactly the drift this suite guards).
    const tools = createAcpTools({ getMasterKey: async () => MASTER_KEY, log: silentLog, createSshSession: () => ({}) });
    const names = tools.map((t) => t.name);
    assert.equal(new Set(names).size, names.length);
  });
});

describe('runSudoCommand', () => {
  it('allows NOPASSWD sudo when no password is stored', async () => {
    let seenPassword = 'not-called';
    const session = {
      execWithSudo: async (command, sudoPassword) => {
        assert.equal(command, 'id -u');
        seenPassword = sudoPassword;
        return { stdout: '0\n', stderr: '', exitCode: 0 };
      },
    };

    const result = await runSudoCommand(session, 'id -u', { sudoPassword: null, profileLabel: 'key-01' });
    assert.equal(seenPassword, null);
    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, '0\n');
  });

  it('maps password-required sudo to SUDO_PASSWORD_MISSING', async () => {
    const session = {
      execWithSudo: async () => ({
        stdout: '', stderr: 'sudo: a password is required', exitCode: 1,
      }),
    };

    const result = await runSudoCommand(session, 'id -u', { sudoPassword: null, profileLabel: 'key-01' });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'SUDO_PASSWORD_MISSING');
    assert.match(result.error, /key-01/);
    assert.match(result.hint, /NOPASSWD/);
  });

  it('keeps ordinary sudo command failures as data', async () => {
    const session = {
      execWithSudo: async () => ({
        stdout: '', stderr: 'permission denied', exitCode: 1,
      }),
    };

    const result = await runSudoCommand(session, 'false', { sudoPassword: 'pw', profileLabel: 'key-01' });
    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 1);
    assert.equal(result.stderr, 'permission denied');
  });
});
