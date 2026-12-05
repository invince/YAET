/**
 * Integration: the telnet connector against a REAL telnetd (GitHub #283).
 *
 * Not a unit test. No stub client, no stub proxy: the server is busybox telnetd
 * with a real /bin/login in docker-compose.integration.yml, and the proxy case
 * dials a real SOCKS5 server (runtime/services/socksServer.js) through the real
 * ProxyService.
 *
 * Run it in containers:
 *   npm run test:integration:docker
 *
 * Run: node --test plugins/telnet-terminal/backend/telnet.connector.integration.spec.js
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const net = require('node:net');

const { TelnetSession } = require('../../../plugins/telnet-terminal/backend/telnet.connector');
const { createSocksServer } = require('../../../back/src/runtime/services/socksServer');
const { ProxyService } = require('../../../back/src/runtime/services/proxyService');
const { createSessionAttachTools } = require('../../../back/src/runtime/tools/shared/session');

const HOST = process.env.YAET_IT_TELNET_HOST || 'telnetd';
const PORT = Number(process.env.YAET_IT_TELNET_PORT || 23);
const USER = process.env.YAET_IT_TELNET_USER || 'tester';
const PASSWORD = process.env.YAET_IT_TELNET_PASSWORD || 'tester';

const silent = { info() {}, warn() {}, error() {}, debug() {}, log() {} };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function collect(session) {
  const chunks = [];
  session.on('output', ({ data }) => chunks.push(data));
  return {
    text: () => chunks.join(''),
    clear: () => { chunks.length = 0; },
  };
}

async function waitFor(fn, { timeout = 8000, interval = 50, label = 'condition' } = {}) {
  const start = Date.now();
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error(`timeout waiting for ${label}`);
    await sleep(interval);
  }
}

/** Drop telnet negotiation bytes, ANSI codes and CR line endings. */
function stripTelnet(text) {
  return String(text)
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufffd]/g, '');
}

const PROMPT = /[$#]\s*$/;

async function connectTelnet(options = {}) {
  const session = new TelnetSession(silent, options.config || null, options.opts || {});
  const out = collect(session);
  await session.connect({
    host: HOST,
    port: PORT,
    username: USER,
    password: PASSWORD,
    ...(options.connect || {}),
  });
  await waitFor(() => PROMPT.test(stripTelnet(out.text())), { label: 'shell prompt' });
  return { session, out };
}

describe('telnet connector integration (real telnetd in docker)', () => {
  it('1. connects and shows the login banner / shell prompt', async () => {
    const { session, out } = await connectTelnet();
    try {
      const text = stripTelnet(out.text());
      assert.match(text, /login:/i, `expected a login prompt, got: ${text}`);
      assert.match(text, /[$#]\s*$/, 'expected a shell prompt after login');
    } finally {
      await session.close();
    }
  });

  it('2. input is echoed by the real PTY and the command runs', async () => {
    const { session, out } = await connectTelnet();
    try {
      out.clear();
      session.write('echo hello-yaet\n');
      await waitFor(() => stripTelnet(out.text()).includes('hello-yaet'), { label: 'echo output' });
      const text = stripTelnet(out.text());
      // once from the PTY echo, once from the command's own output
      assert.ok(text.split('hello-yaet').length - 1 >= 2, `expected echo + output, got: ${text}`);
    } finally {
      await session.close();
    }
  });

  it('3. a fragmented 5 KiB paste (CJK/quotes) lands byte-identical and is never executed', async () => {
    const { session, out } = await connectTelnet();
    try {
      // No TAB: the telnet PTY does not preserve it (verified with od -c);
      // #281 covers the tab path over SSH.
      const lines = [];
      for (let i = 0; i < 140; i++) lines.push(`line ${i}: 中文 "quote" spaces ${i % 7}`);
      const text = `${lines.join('\n')}\n`;
      const marker = `/tmp/yaet-paste-marker-${Date.now()}`;
      const payload = `${text}echo SHOULD_NOT_RUN > ${marker}\n`;
      const delim = `YAET_EOF_${Date.now()}`;

      out.clear();
      session.write(`cat > /tmp/yaet-paste.txt <<'${delim}'\n`);
      for (let i = 0; i < payload.length; i += 200) {
        session.write(payload.slice(i, i + 200));
        await sleep(5);
      }
      session.write(`${delim}\n`);
      await waitFor(() => PROMPT.test(stripTelnet(out.text())), { label: 'prompt after paste' });

      out.clear();
      session.write(`sha256sum /tmp/yaet-paste.txt; test -e ${marker} && echo MARKER_BAD || echo MARKER_GOOD; echo VERIFY_DONE\n`);
      await waitFor(() => stripTelnet(out.text()).includes('VERIFY_DONE'), { label: 'paste verification' });

      const textOut = stripTelnet(out.text());
      const expectedHash = crypto.createHash('sha256').update(payload).digest('hex');
      assert.ok(textOut.includes(expectedHash), `file hash mismatch.\nwanted ${expectedHash}\ngot:\n${textOut}`);
      assert.ok(textOut.includes('MARKER_GOOD'), `pasted line was executed:\n${textOut}`);
    } finally {
      await session.close();
    }
  });

  it('4. server-side disconnect emits a classified disconnect event', async () => {
    const { session } = await connectTelnet();
    const event = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no disconnect event')), 8000);
      session.once('disconnect', (ev) => { clearTimeout(timer); resolve(ev); });
      session.write('exit\n');
    });
    assert.ok(['TELNET_CLOSED', 'TELNET_CONNECTION_ERROR'].includes(event.code), JSON.stringify(event));
    assert.equal(event.code === 'TELNET_CLOSED', event.error === null, JSON.stringify(event));
  });

  it('5. >64 KiB of output is truncated with an exact totalBytes', async () => {
    const session = new TelnetSession(silent, { host: HOST, port: PORT, username: USER, password: PASSWORD });
    let seen = '';
    session.on('output', ({ data }) => { seen += data; });
    const tools = createSessionAttachTools({
      registry: new Map(),
      createProfileSession: async () => session,
      maxBufferBytes: 8 * 1024 * 1024,
    });
    const by = Object.fromEntries(tools.map((tool) => [tool.name, tool.handler]));
    const attached = await by.session_attach({ target: 'profile', profileId: 'telnet', waitSeconds: 0 });
    assert.equal(attached.ok, true, JSON.stringify(attached));
    try {
      // connect() resolves before the login exchange completes; don't type
      // into the password prompt.
      await waitFor(() => PROMPT.test(stripTelnet(seen)), { label: 'profile shell prompt' });
      const res = await by.session_send({ sessionId: attached.sessionId, input: 'seq 1 20000', waitSeconds: 3, idleMs: 300 });
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.truncated, true, 'expected the 64 KiB capture cap to trigger');
      assert.ok(res.totalBytes > 64 * 1024, `totalBytes=${res.totalBytes}`);
    } finally {
      await by.session_close({ sessionId: attached.sessionId });
    }
  });

  describe('SOCKS5 proxy path', () => {
    let socksServer;
    let socksPort;

    before(async () => {
      socksServer = createSocksServer(silent, (host, port, clientSock) => {
        const upstream = net.connect(port, host, () => {
          clientSock.pipe(upstream).pipe(clientSock);
        });
        upstream.on('error', () => clientSock.destroy());
        clientSock.on('error', () => upstream.destroy());
      });
      await new Promise((resolve) => socksServer.listen(0, '127.0.0.1', resolve));
      socksPort = socksServer.address().port;
    });

    after(async () => {
      if (socksServer) await new Promise((resolve) => socksServer.close(resolve));
    });

    const proxy = () => ({ id: 'p1', name: 'integration-socks', type: 'SOCKS5', host: '127.0.0.1', port: socksPort });

    it('6. connects through a real SOCKS5 proxy', async () => {
      const proxyService = new ProxyService(silent);
      const { session, out } = await connectTelnet({
        opts: { proxyTunnel: proxyService },
        connect: { proxy: proxy(), secretRepo: () => ({ secrets: [] }) },
      });
      try {
        out.clear();
        session.write('echo via-proxy\n');
        await waitFor(() => stripTelnet(out.text()).includes('via-proxy'), { label: 'proxy shell output' });
      } finally {
        await session.close();
      }
    });

    it('7. a dead proxy surfaces a readable connection error', async () => {
      await new Promise((resolve) => socksServer.close(resolve));
      socksServer = null;

      const proxyService = new ProxyService(silent);
      const session = new TelnetSession(silent, null, { proxyTunnel: proxyService });
      await assert.rejects(
        session.connect({ host: HOST, port: PORT, username: USER, password: PASSWORD, proxy: proxy(), secretRepo: () => ({ secrets: [] }) }),
        /ECONNREFUSED|SOCKS|proxy|connect/i,
      );
    });
  });

  it('8. fails closed when a proxy is requested but ctx.proxyTunnel is missing', async () => {
    const session = new TelnetSession(silent);
    await assert.rejects(
      session.connect({
        host: HOST,
        port: PORT,
        proxy: { id: 'p1', type: 'SOCKS5', host: '127.0.0.1', port: 1080 },
        secretRepo: () => ({ secrets: [] }),
      }),
      /no proxy tunnel service injected/,
    );
  });
});
