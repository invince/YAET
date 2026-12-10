/**
 * RDP RDCleanPath proxy against a real TLS peer, issue #285.
 *
 * Two properties that unit tests cannot prove with the real handshake path:
 *   1. The destination whitelist is enforced *before* any TCP connection:
 *      a renderer asking for another host must get an error PDU and the
 *      target must never see a connection (the proxy must not be a pivot).
 *   2. TLS uses the profile host as SNI, so a server behind a shared IP gets
 *      the certificate for the name the user actually typed. The fake RDP
 *      server below is a real TCP + real TLS server; only the RDP negotiation
 *      after X.224 is stubbed (ironrdp-wasm lives in the renderer).
 */
const test = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const tls = require('node:tls');
const fs = require('node:fs');
const path = require('node:path');
const WebSocket = require('ws');

const { startProxy } = require('../../../plugins/rdp-remote-desktop/backend/rdp.proxy');

const VERSION_1 = 3390;
const CERT = fs.readFileSync(path.join(__dirname, 'fixtures/server-cert.pem'));
const KEY = fs.readFileSync(path.join(__dirname, 'fixtures/server-key.pem'));

function quietLog() {
  const lines = [];
  const push = (...a) => lines.push(a.join(' '));
  return { lines, info: push, warn: push, error: push, debug: push };
}

// ── minimal DER encoder/decoder (mirrors the wire format the proxy parses) ──

function derLength(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag, content) {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

function integer(value) {
  if (value === 0) return tlv(0x02, Buffer.from([0]));
  const bytes = [];
  let v = value;
  while (v > 0) {
    bytes.unshift(v & 0xff);
    v >>= 8;
  }
  if (bytes[0] & 0x80) bytes.unshift(0);
  return tlv(0x02, Buffer.from(bytes));
}

function utf8(s) {
  return tlv(0x0c, Buffer.from(s, 'utf8'));
}

function octet(buf) {
  return tlv(0x04, buf);
}

function ctx(n, content) {
  return tlv(0xa0 + n, content);
}

function buildRequest(destination) {
  return tlv(0x30, Buffer.concat([
    ctx(0, integer(VERSION_1)),
    ctx(2, utf8(destination)),
    ctx(6, octet(Buffer.from([0x03, 0x00, 0x00, 0x13, 0x0e, 0xe0, 0x00, 0x00, 0x00, 0x00, 0x00]))),
  ]));
}

function readTlv(buf, offset) {
  const tag = buf[offset];
  const first = buf[offset + 1];
  let length;
  let header;
  if (first < 0x80) {
    length = first;
    header = 2;
  } else {
    const n = first & 0x7f;
    length = 0;
    for (let i = 0; i < n; i++) length = (length << 8) | buf[offset + 2 + i];
    header = 2 + n;
  }
  return { tag, value: buf.subarray(offset + header, offset + header + length), total: header + length };
}

function responseTags(buf) {
  const outer = readTlv(buf, 0);
  assert.equal(outer.tag, 0x30, 'response should be a DER SEQUENCE');
  const tags = [];
  let offset = 0;
  while (offset < outer.value.length) {
    const child = readTlv(outer.value, offset);
    tags.push(child.tag & 0x1f);
    offset += child.total;
  }
  return tags;
}

// ── fake RDP server: plain X.224 answer, then a real TLS upgrade ────────────

function startFakeRdpServer() {
  const state = { connections: 0, sni: [] };

  const tlsServer = tls.createServer(
    {
      key: KEY,
      cert: CERT,
      SNICallback: (servername, cb) => {
        state.sni.push(servername);
        cb(null, tls.createSecureContext({ key: KEY, cert: CERT }));
      },
    },
    (socket) => {
      socket.on('error', () => {});
      socket.end();
    }
  );

  const server = net.createServer((socket) => {
    state.connections += 1;
    socket.on('error', () => {});
    socket.once('data', () => {
      // Real X.224 Connection Confirm framing is irrelevant here: the proxy
      // only requires a non-empty first response before it starts TLS.
      socket.write(Buffer.from([0x03, 0x00, 0x00, 0x13, 0x0e, 0xd0, 0x00, 0x00, 0x12, 0x34, 0x00]));
      // Hand the plaintext socket over to the TLS server; the proxy's
      // ClientHello is already on its way.
      tlsServer.emit('connection', socket);
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        state,
        port: server.address().port,
        close: () => new Promise((r) => {
          server.close(() => tlsServer.close(() => r()));
        }),
      });
    });
  });
}

function wsRequest(port, request) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const response = new Promise((resolve, reject) => {
    ws.once('message', (data) => resolve(Buffer.from(data)));
    ws.once('error', reject);
    ws.once('close', () => reject(new Error('proxy closed before a response')));
  });
  return new Promise((resolve, reject) => {
    ws.once('open', () => {
      ws.send(request);
      resolve({ ws, response });
    });
    ws.once('error', reject);
  });
}

test('RDP proxy: rejects a destination outside the profile without connecting', async () => {
  const fake = await startFakeRdpServer();
  const proxy = await startProxy(quietLog(), { host: 'localhost', port: fake.port }, 'it-whitelist');
  try {
    const { ws, response } = await wsRequest(proxy.port, buildRequest('127.0.0.1:9999'));
    const tags = responseTags(await response);
    assert.ok(tags.includes(1), `expected an error PDU (context tag 1), got tags ${JSON.stringify(tags)}`);
    assert.equal(fake.state.connections, 0, 'the proxy must not open a TCP connection for a rejected destination');
    ws.close();
  } finally {
    await proxy.close();
    await fake.close();
  }
});

test('RDP proxy: TLS uses the profile host as SNI and returns the certificate chain', async () => {
  const fake = await startFakeRdpServer();
  const proxy = await startProxy(quietLog(), { host: 'localhost', port: fake.port }, 'it-sni');
  try {
    const { ws, response } = await wsRequest(proxy.port, buildRequest(`localhost:${fake.port}`));
    const tags = responseTags(await response);
    assert.ok(!tags.includes(1), `unexpected error PDU, tags ${JSON.stringify(tags)}`);
    assert.ok(tags.includes(6), 'response should carry the X.224 response');
    assert.ok(tags.includes(7), 'response should carry the server certificate chain');
    assert.ok(tags.includes(9), 'response should carry the server address');
    assert.deepEqual(fake.state.sni, ['localhost'], `SNI should be the profile host, got ${JSON.stringify(fake.state.sni)}`);
    ws.close();
  } finally {
    await proxy.close();
    await fake.close();
  }
});
