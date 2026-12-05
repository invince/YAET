/**
 * Proxy tunnel injection for the SSH connector (GitHub #271).
 *
 * `plugins/<name>/backend` may only depend on `back/src/runtime/interfaces/**`,
 * so the connector must NOT require `runtime/services/proxyService`. The
 * composition root injects the capability as `proxyTunnel` — either an instance
 * or a `(log) => instance` factory — and the connector fails closed when a proxy
 * is requested but nothing was injected.
 *
 * Run: node --test plugins/ssh-terminal/backend/ssh.connector.proxy.spec.js
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { SshTerminalSession } = require('./ssh.connector');

const silent = { info() {}, warn() {}, error() {}, debug() {} };

/** Fake tunnelling service: records the call, then fails so no socket is dialled. */
function fakeTunnel() {
  const calls = [];
  return {
    calls,
    createProxyConnection(proxy, host, port, secretRepo) {
      calls.push({ proxy, host, port, secretRepo });
      throw new Error('tunnel-unreachable');
    },
  };
}

const PROXY = { id: 'p1', name: 'lab', host: '127.0.0.1', port: 1080, type: 'SOCKS5' };
const secretRepo = () => ({ secrets: [] });

describe('ssh connector: proxy tunnel injection', () => {
  it('source never imports runtime/services/proxyService', () => {
    const src = fs.readFileSync(path.join(__dirname, 'ssh.connector.js'), 'utf8');
    assert.equal(
      src.includes('runtime/services/proxyService'),
      false,
      'ssh.connector.js must not import runtime/services/proxyService',
    );
  });

  it('uses the injected service instance', async () => {
    const tunnel = fakeTunnel();
    const session = new SshTerminalSession(silent, null, { proxyTunnel: tunnel });

    await assert.rejects(
      session.connect({ host: 'srv.lan', port: 2222, proxy: PROXY, secretRepo }),
      /tunnel-unreachable/,
    );

    assert.equal(tunnel.calls.length, 1);
    assert.deepEqual(tunnel.calls[0], { proxy: PROXY, host: 'srv.lan', port: 2222, secretRepo });
  });

  it('accepts a (log) => instance factory and defaults the port to 22', async () => {
    const tunnel = fakeTunnel();
    const seen = [];
    const session = new SshTerminalSession(silent, null, {
      proxyTunnel: (log) => {
        seen.push(log);
        return tunnel;
      },
    });

    await assert.rejects(
      session.connect({ host: 'srv.lan', proxy: PROXY, secretRepo }),
      /tunnel-unreachable/,
    );

    assert.deepEqual(seen, [silent], 'factory is called with the session logger');
    assert.equal(tunnel.calls[0].port, 22);
  });

  it('fails closed when a proxy is requested but nothing was injected', async () => {
    const session = new SshTerminalSession(silent);

    await assert.rejects(
      session.connect({ host: 'srv.lan', port: 22, proxy: PROXY, secretRepo }),
      /no proxy tunnel service injected/,
    );
  });

  it('rejects an injected object that cannot tunnel', async () => {
    const session = new SshTerminalSession(silent, null, { proxyTunnel: { notATunnel: true } });

    await assert.rejects(
      session.connect({ host: 'srv.lan', port: 22, proxy: PROXY, secretRepo }),
      /no proxy tunnel service injected/,
    );
  });
});
