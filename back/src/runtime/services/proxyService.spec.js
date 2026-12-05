/**
 * ProxyService: URL construction, SOCKS option mapping, HTTP CONNECT tunnel.
 * Run: node --test back/src/runtime/services/proxyService.spec.js
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const socks = require('socks');

const { ProxyService } = require('./proxyService');

function fakeLog() {
  const calls = [];
  return {
    calls,
    info: (...a) => calls.push(['info', ...a]),
    warn: (...a) => calls.push(['warn', ...a]),
    error: (...a) => calls.push(['error', ...a]),
  };
}

function repo(secrets) {
  return () => ({ secrets });
}

let origSocksCreate;
beforeEach(() => {
  origSocksCreate = socks.SocksClient.createConnection;
});
afterEach(() => {
  socks.SocksClient.createConnection = origSocksCreate;
});

describe('getProxyUrl', () => {
  it('returns null without a proxy', () => {
    assert.equal(new ProxyService(fakeLog()).getProxyUrl(null, repo([])), null);
  });

  it('builds an unauthenticated URL', () => {
    const svc = new ProxyService(fakeLog());
    assert.equal(svc.getProxyUrl({ host: 'h', port: 8080 }, repo([])), 'http://h:8080');
  });

  it('URL-encodes secret credentials', () => {
    const svc = new ProxyService(fakeLog());
    const secrets = [{ id: 's', login: 'logi n', password: 'p@ss' }];
    assert.equal(
      svc.getProxyUrl({ host: 'h', port: 8080, secretId: 's' }, repo(secrets)),
      'http://logi%20n:p%40ss@h:8080',
    );
  });

  it('warns and falls back when the secret is missing', () => {
    const log = fakeLog();
    const svc = new ProxyService(log);
    assert.equal(svc.getProxyUrl({ host: 'h', port: 8080, secretId: 'gone' }, repo([])), 'http://h:8080');
    assert.ok(log.calls.some(([level]) => level === 'warn'));
  });

  it('warns and falls back when secrets are unavailable', () => {
    const log = fakeLog();
    const svc = new ProxyService(log);
    assert.equal(svc.getProxyUrl({ host: 'h', port: 8080, secretId: 's' }, () => null), 'http://h:8080');
    assert.ok(log.calls.some(([level]) => level === 'warn'));
  });
});

describe('createSOCKSConnection', () => {
  it('maps SOCKS5 credentials and destination', async () => {
    let seen;
    socks.SocksClient.createConnection = async (opts) => {
      seen = opts;
      return { socket: { fake: true } };
    };
    const svc = new ProxyService(fakeLog());
    const socket = await svc.createSOCKSConnection(
      { host: 'p', port: 1080, type: 'SOCKS5', secretId: 's' },
      'target', 22,
      repo([{ id: 's', login: 'u', password: 'p' }]),
    );
    assert.deepEqual(socket, { fake: true });
    assert.deepEqual(seen, {
      proxy: { host: 'p', port: 1080, type: 5, userId: 'u', password: 'p' },
      command: 'connect',
      destination: { host: 'target', port: 22 },
    });
  });

  it('maps SOCKS4 to type 4', async () => {
    let seen;
    socks.SocksClient.createConnection = async (opts) => {
      seen = opts;
      return { socket: {} };
    };
    await new ProxyService(fakeLog()).createSOCKSConnection(
      { host: 'p', port: 1080, type: 'SOCKS4' }, 't', 80, repo([]),
    );
    assert.equal(seen.proxy.type, 4);
  });

  it('warns when the secret is incomplete', async () => {
    socks.SocksClient.createConnection = async () => ({ socket: {} });
    const log = fakeLog();
    await new ProxyService(log).createSOCKSConnection(
      { host: 'p', port: 1080, type: 'SOCKS5', secretId: 's' }, 't', 80, repo([]),
    );
    assert.ok(log.calls.some(([level]) => level === 'warn'));
  });

  it('propagates a connection failure', async () => {
    socks.SocksClient.createConnection = async () => { throw new Error('refused'); };
    await assert.rejects(
      new ProxyService(fakeLog()).createSOCKSConnection(
        { host: 'p', port: 1080, type: 'SOCKS5' }, 't', 80, repo([]),
      ),
      /refused/,
    );
  });

  it('requires a proxy', async () => {
    await assert.rejects(
      new ProxyService(fakeLog()).createSOCKSConnection(null, 't', 80, repo([])),
      /Proxy configuration is required/,
    );
  });
});

function startProxyServer(response) {
  return new Promise((resolve) => {
    const captured = [];
    const server = net.createServer((socket) => {
      socket.once('data', (data) => {
        captured.push(data.toString());
        socket.write(response);
        if (response.startsWith('HTTP/1.1 200')) return;
        socket.end();
      });
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, captured, port: server.address().port });
    });
  });
}

describe('createHTTPProxyConnection', () => {
  it('sends CONNECT with Basic auth and resolves on 200', async () => {
    const { server, captured, port } = await startProxyServer('HTTP/1.1 200 Connection established\r\n\r\n');
    try {
      const socket = await new ProxyService(fakeLog()).createHTTPProxyConnection(
        { host: '127.0.0.1', port, type: 'HTTP', secretId: 's' },
        'target', 22,
        repo([{ id: 's', login: 'user', password: 'pass' }]),
      );
      assert.equal(typeof socket.write, 'function');
      const request = captured[0];
      assert.match(request, /^CONNECT target:22 HTTP\/1\.1\r\n/);
      assert.match(request, /Proxy-Authorization: Basic dXNlcjpwYXNz\r\n/);
      socket.destroy();
    } finally {
      server.close();
    }
  });

  it('rejects a non-200 CONNECT response', async () => {
    const { server, port } = await startProxyServer('HTTP/1.1 403 Forbidden\r\n\r\n');
    try {
      await assert.rejects(
        new ProxyService(fakeLog()).createHTTPProxyConnection(
          { host: '127.0.0.1', port, type: 'HTTP' }, 'target', 22, repo([]),
        ),
        /status 403/,
      );
    } finally {
      server.close();
    }
  });
});

describe('createProxyConnection', () => {
  it('requires a proxy', async () => {
    await assert.rejects(
      new ProxyService(fakeLog()).createProxyConnection(null, 't', 80, repo([])),
      /Proxy configuration is required/,
    );
  });

  it('rejects an unsupported type', async () => {
    await assert.rejects(
      new ProxyService(fakeLog()).createProxyConnection({ type: 'FTP' }, 't', 80, repo([])),
      /Unsupported proxy type/,
    );
  });
});
