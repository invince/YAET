/**
 * VNC desktop against a real RFB server (Xvfb + x11vnc), issue #285.
 *
 * The unit spec (`vnc.connector.binding.spec.js`) proves the bridge binds
 * loopback and relays opaque bytes. This one proves the *same shipped bridge*
 * can carry a complete RFB handshake to a real server, in both directions:
 * version exchange, security-type negotiation, SecurityResult and ServerInit.
 * A hand-written banner cannot fake that framing.
 *
 * Skipped (with a loud reason) when the container stack is not running, so a
 * bare `node --test` on a developer machine stays green; the docker runner
 * always sets the env vars.
 */
const test = require('node:test');
const assert = require('node:assert');
const WebSocket = require('ws');

const { VncDesktop } = require('../../../plugins/vnc-remote-desktop/backend/vnc.connector');

const HOST = process.env.YAET_IT_VNC_HOST;
const PORT = Number(process.env.YAET_IT_VNC_PORT || 5900);

function quietLog() {
  const lines = [];
  const push = (...a) => lines.push(a.join(' '));
  return { lines, info: push, warn: push, error: push, debug: push };
}

async function waitForEvent(emitter, event) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), 5000);
    emitter.once(event, () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** WebSocket byte stream with an exact-length reader (RFB is length-prefixed). */
function byteStream(ws) {
  let buffer = Buffer.alloc(0);
  const waiters = [];

  ws.on('message', (data) => {
    buffer = Buffer.concat([buffer, Buffer.from(data)]);
    while (waiters.length && buffer.length >= waiters[0].n) {
      const { n, resolve } = waiters.shift();
      const out = buffer.subarray(0, n);
      buffer = buffer.subarray(n);
      resolve(out);
    }
  });

  return {
    read(n) {
      if (buffer.length >= n) {
        const out = buffer.subarray(0, n);
        buffer = buffer.subarray(n);
        return Promise.resolve(out);
      }
      return new Promise((resolve) => waiters.push({ n, resolve }));
    },
    send(buf) {
      ws.send(buf);
    },
  };
}

test('VNC bridge: real RFB handshake through the shipped WebSocket proxy', { skip: HOST ? false : 'YAET_IT_VNC_HOST not set (container stack not running)' }, async () => {
  const log = quietLog();
  const desktop = new VncDesktop(log, { host: HOST, port: PORT });

  try {
    const { proxyPort } = await desktop.connect();
    const wss = desktop.getWss();
    if (wss._server) {
      await new Promise((resolve) => {
        if (wss._server.listening) return resolve();
        wss._server.once('listening', resolve);
      });
    }
    const bound = wss._server.address();
    assert.equal(bound.address, '127.0.0.1', `bridge must bind 127.0.0.1, got ${bound.address}`);

    const ws = new WebSocket(`ws://127.0.0.1:${proxyPort}`);
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    // The TCP connection to the VNC server is made per WebSocket client.
    await waitForEvent(desktop, 'connected');
    const stream = byteStream(ws);

    // 1. ProtocolVersion, server -> client, then the client's reply.
    const banner = (await stream.read(12)).toString('latin1');
    assert.match(banner, /^RFB \d{3}\.\d{3}\n$/, `unexpected RFB banner: ${JSON.stringify(banner)}`);
    stream.send(Buffer.from('RFB 003.008\n', 'latin1'));

    // 2. Security types: [count, type...]. x11vnc runs -nopw, so None (1) is offered.
    const count = (await stream.read(1))[0];
    assert.ok(count > 0, 'server offered no security type');
    const types = [...(await stream.read(count))];
    assert.ok(types.includes(1), `expected security type None (1), got ${JSON.stringify(types)}`);

    // 3. Choose None; the server answers SecurityResult (0 = OK).
    stream.send(Buffer.from([1]));
    const securityResult = (await stream.read(4)).readUInt32BE(0);
    assert.equal(securityResult, 0, 'SecurityResult should be OK for None');

    // 4. ClientInit (shared=1) -> ServerInit: 2+2+16 bytes of header at least.
    stream.send(Buffer.from([1]));
    const serverInitHeader = await stream.read(24);
    const width = serverInitHeader.readUInt16BE(0);
    const height = serverInitHeader.readUInt16BE(2);
    assert.ok(width > 0 && height > 0, `ServerInit has a bogus framebuffer ${width}x${height}`);

    ws.close();
  } finally {
    await desktop.disconnect();
  }
});
