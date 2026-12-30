/**
 * Unit tests for the RDP proxy's trust-on-first-use certificate pinning (#329).
 * Run: node --test plugins/rdp-remote-desktop/backend/rdp.proxy.spec.js
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  rdpKnownHostsPath,
  pinKey,
  certFingerprint,
  verifyRdpCertificate,
  verifyRdpCertificateWithStore,
  trustRdpCertificate,
} = require('./rdp.proxy');

const CERT_A = Buffer.from('certificate-a');
const CERT_B = Buffer.from('certificate-b');
const HOST = 'rdp.example.test';
const PORT = 3389;

function fakeTlsSocket(raw) {
  return { getPeerCertificate: () => (raw ? { raw } : {}) };
}

function quietLog() {
  const lines = { info: [], warn: [], debug: [], error: [] };
  return {
    lines,
    info: (m) => lines.info.push(m),
    warn: (m) => lines.warn.push(m),
    debug: (m) => lines.debug.push(m),
    error: (m) => lines.error.push(m),
  };
}

describe('RDP certificate pinning (TOFU)', () => {
  let home;
  let savedHome;
  let savedNodeEnv;

  beforeEach(() => {
    savedHome = process.env.YAET_HOME;
    savedNodeEnv = process.env.NODE_ENV;
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-rdp-hosts-'));
    process.env.YAET_HOME = home;
    delete process.env.NODE_ENV;
  });

  afterEach(() => {
    if (savedHome === undefined) delete process.env.YAET_HOME;
    else process.env.YAET_HOME = savedHome;
    if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = savedNodeEnv;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('pins an unknown host on first connect and continues', () => {
    const log = quietLog();
    const fingerprint = verifyRdpCertificate(fakeTlsSocket(CERT_A), HOST, PORT, log);

    assert.equal(fingerprint, certFingerprint({ raw: CERT_A }));
    const pins = JSON.parse(fs.readFileSync(rdpKnownHostsPath(), 'utf8'));
    assert.equal(pins[`${HOST}:${PORT}`], fingerprint);
    assert.ok(log.lines.info.some((line) => line.includes(fingerprint)), 'the pin is logged at info');
  });

  it('accepts an unchanged certificate silently', () => {
    verifyRdpCertificate(fakeTlsSocket(CERT_A), HOST, PORT, quietLog());
    const log = quietLog();

    assert.equal(verifyRdpCertificate(fakeTlsSocket(CERT_A), HOST, PORT, log), certFingerprint({ raw: CERT_A }));
    assert.deepEqual(log.lines.info, []);
    assert.deepEqual(log.lines.warn, []);
  });

  it('refuses a changed certificate with RDP_CERT_CHANGED naming both fingerprints', () => {
    const pinned = verifyRdpCertificate(fakeTlsSocket(CERT_A), HOST, PORT, quietLog());
    const presented = certFingerprint({ raw: CERT_B });

    assert.throws(
      () => verifyRdpCertificate(fakeTlsSocket(CERT_B), HOST, PORT, quietLog()),
      (err) => {
        assert.equal(err.code, 'RDP_CERT_CHANGED');
        assert.match(err.message, new RegExp(pinned));
        assert.match(err.message, new RegExp(presented));
        return true;
      },
    );

    const pins = JSON.parse(fs.readFileSync(rdpKnownHostsPath(), 'utf8'));
    assert.equal(pins[`${HOST}:${PORT}`], pinned, 'a refused certificate must not overwrite the pin');
  });

  it('rewrites the pin when the new certificate is explicitly trusted', () => {
    verifyRdpCertificate(fakeTlsSocket(CERT_A), HOST, PORT, quietLog());
    const newFingerprint = certFingerprint({ raw: CERT_B });

    trustRdpCertificate(HOST, PORT, newFingerprint, quietLog());

    const pins = JSON.parse(fs.readFileSync(rdpKnownHostsPath(), 'utf8'));
    assert.equal(pins[`${HOST}:${PORT}`], newFingerprint);
    assert.equal(verifyRdpCertificate(fakeTlsSocket(CERT_B), HOST, PORT, quietLog()), newFingerprint);
  });

  it('clears the pin when re-trusted without a fingerprint, re-pinning the next cert', () => {
    verifyRdpCertificate(fakeTlsSocket(CERT_A), HOST, PORT, quietLog());

    trustRdpCertificate(HOST, PORT, null, quietLog());
    assert.deepEqual(JSON.parse(fs.readFileSync(rdpKnownHostsPath(), 'utf8')), {});

    verifyRdpCertificate(fakeTlsSocket(CERT_B), HOST, PORT, quietLog());
    const pins = JSON.parse(fs.readFileSync(rdpKnownHostsPath(), 'utf8'));
    assert.equal(pins[`${HOST}:${PORT}`], certFingerprint({ raw: CERT_B }));
  });

  it('treats a corrupt pin file as no pins and logs instead of throwing', () => {
    fs.mkdirSync(path.dirname(rdpKnownHostsPath()), { recursive: true });
    fs.writeFileSync(rdpKnownHostsPath(), 'not json{', 'utf8');
    const log = quietLog();

    assert.doesNotThrow(() => verifyRdpCertificate(fakeTlsSocket(CERT_A), HOST, PORT, log));
    assert.ok(log.lines.warn.some((line) => line.includes('corrupt')));
    const pins = JSON.parse(fs.readFileSync(rdpKnownHostsPath(), 'utf8'));
    assert.equal(pins[`${HOST}:${PORT}`], certFingerprint({ raw: CERT_A }));
  });

  it('keys pins per host:port, including IPv6', () => {
    verifyRdpCertificate(fakeTlsSocket(CERT_A), HOST, PORT, quietLog());
    verifyRdpCertificate(fakeTlsSocket(CERT_B), HOST, 3390, quietLog());

    const pins = JSON.parse(fs.readFileSync(rdpKnownHostsPath(), 'utf8'));
    assert.equal(pins[`${HOST}:${PORT}`], certFingerprint({ raw: CERT_A }));
    assert.equal(pins[`${HOST}:3390`], certFingerprint({ raw: CERT_B }));
    assert.equal(pinKey('2001:db8::1', 3389), '[2001:db8::1]:3389');
  });

  it('rejects a peer with no certificate', () => {
    assert.throws(
      () => verifyRdpCertificate(fakeTlsSocket(null), HOST, PORT, quietLog()),
      (err) => err.code === 'RDP_CERT_MISSING',
    );
  });

  it('pins through an injected store without touching the config dir', async () => {
    const pins = new Map();
    const store = {
      async getPin(key) { return pins.has(key) ? pins.get(key) : null; },
      async setPin(key, fp) { pins.set(key, fp); },
      async clearPin(key) { pins.delete(key); },
    };
    const fpA = certFingerprint({ raw: CERT_A });
    const fpB = certFingerprint({ raw: CERT_B });

    assert.equal(
      await verifyRdpCertificateWithStore(fakeTlsSocket(CERT_A), HOST, PORT, quietLog(), store),
      fpA,
    );
    assert.equal(pins.get(`${HOST}:${PORT}`), fpA);
    assert.equal(fs.existsSync(rdpKnownHostsPath()), false, 'store path must not write the file');

    await assert.rejects(
      verifyRdpCertificateWithStore(fakeTlsSocket(CERT_B), HOST, PORT, quietLog(), store),
      (err) => err.code === 'RDP_CERT_CHANGED' && err.pinnedFingerprint === fpA && err.presentedFingerprint === fpB,
    );
    assert.equal(pins.get(`${HOST}:${PORT}`), fpA, 'a refused certificate must not overwrite the pin');
    assert.equal(
      await verifyRdpCertificateWithStore(fakeTlsSocket(CERT_A), HOST, PORT, quietLog(), store),
      fpA,
    );
  });

  it('falls back to the config-dir file when no store is given', async () => {
    const fp = await verifyRdpCertificateWithStore(fakeTlsSocket(CERT_A), HOST, PORT, quietLog(), null);
    const pins = JSON.parse(fs.readFileSync(rdpKnownHostsPath(), 'utf8'));
    assert.equal(pins[`${HOST}:${PORT}`], fp);
  });
});
