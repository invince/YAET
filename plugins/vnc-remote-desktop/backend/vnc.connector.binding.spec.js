/**
 * The VNC desktop's WebSocket bridge is an *unauthenticated byte pipe* to the
 * RFB server, so where it listens is a security property, not a detail.
 *
 * Regression: `new WebSocket.Server({ port })` without `host` binds 0.0.0.0 —
 * the proxy (and therefore the VNC server behind it) was reachable from the
 * whole LAN while the log line claimed "ws://localhost:<port>".
 *
 * The RDP proxy next door already pins `host: '127.0.0.1'`; this spec keeps VNC
 * honest. It also exercises the relay itself (bytes in both directions), which
 * needs no RFB server — the bridge is protocol-agnostic.
 */
const test = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const WebSocket = require('ws');

const { VncDesktop } = require('./vnc.connector');

function quietLog() {
  const lines = [];
  const push = (...a) => lines.push(a.join(' '));
  return { lines, info: push, warn: push, error: push, debug: push };
}

function startFakeVncServer() {
  const received = [];
  const server = net.createServer((socket) => {
    socket.on('data', (d) => received.push(d));
    socket.write(Buffer.from('RFB 003.008\n'));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port, received });
    });
  });
}

test('VNC bridge binds loopback only and relays bytes both ways', async () => {
  const fake = await startFakeVncServer();
  const log = quietLog();
  const desktop = new VncDesktop(log, { host: '127.0.0.1', port: fake.port });

  try {
    const { proxyPort } = await desktop.connect();
    const wss = desktop.getWss();
    assert.ok(wss, 'ws server should exist after connect()');

    // `ws` starts listening asynchronously — wait for it before inspecting.
    if (wss._server) {
      await new Promise((resolve) => {
        if (wss._server.listening) return resolve();
        wss._server.once('listening', resolve);
      });
    }

    // The security property: loopback only, never 0.0.0.0.
    const bound = wss._server.address();
    assert.equal(bound.address, '127.0.0.1', `bridge must bind 127.0.0.1, got ${bound.address}`);
    assert.equal(bound.port, proxyPort);

    // The relay still works in both directions (protocol-agnostic).
    const client = new WebSocket(`ws://127.0.0.1:${proxyPort}`);
    const inbound = [];
    client.on('message', (m) => inbound.push(Buffer.from(m)));

    await new Promise((resolve, reject) => {
      client.once('open', resolve);
      client.once('error', reject);
    });

    client.send(Buffer.from('PING-to-vnc'));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(Buffer.concat(fake.received).toString(), 'PING-to-vnc');

    await new Promise((r) => setTimeout(r, 50));
    assert.match(Buffer.concat(inbound).toString(), /RFB 003\.008/);

    client.close();
  } finally {
    await desktop.disconnect();
    fake.server.close();
  }
});
