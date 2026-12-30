/**
 * RDP certificate pin store (TOFU), owned by the main process.
 *
 * The RDP plugin backend runs in a permission-model child process that may
 * only write its own temp dir, so it cannot persist `rdp_known_hosts.json`
 * itself (doing so threw ERR_ACCESS_DENIED and every RDP connect failed at
 * the handshake). This service owns the file and is handed to the child
 * through the `rdpKnownHosts` capability, the same way SSH host keys go
 * through `knownHosts`.
 *
 * File shape: `{ "<host>:<port>": "<sha256 hex of leaf DER>" }` at
 * `<configDir>/rdp_known_hosts.json` (0600, atomic tmp+rename).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getAppConfigPath } = require('./envConfig');

const RDP_KNOWN_HOSTS_FILE = 'rdp_known_hosts.json';

function rdpKnownHostsPath() {
  return path.join(getAppConfigPath(), RDP_KNOWN_HOSTS_FILE);
}

class RdpKnownHostsService {
  constructor(logger) {
    this.logger = logger || null;
  }

  filePath() {
    return rdpKnownHostsPath();
  }

  /** Read the pin map; corrupt/missing files count as "no pins" and warn. */
  read() {
    let raw;
    try {
      raw = fs.readFileSync(this.filePath(), 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') {
        this.logger?.warn?.(`[rdp] cannot read ${RDP_KNOWN_HOSTS_FILE} (${err.message}); treating every host as unpinned`);
      }
      return {};
    }
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('expected a JSON object of host:port -> fingerprint');
      }
      return parsed;
    } catch (err) {
      this.logger?.warn?.(`[rdp] ignoring corrupt ${RDP_KNOWN_HOSTS_FILE} (${err.message}); treating every host as unpinned`);
      return {};
    }
  }

  write(pins) {
    const file = this.filePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmp, `${JSON.stringify(pins, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw err;
    }
  }

  list() {
    return this.read();
  }

  /** Pinned fingerprint for a `<host>:<port>` key, or null when unpinned. */
  getPin(key) {
    const pins = this.read();
    return Object.prototype.hasOwnProperty.call(pins, key) ? pins[key] : null;
  }

  /** Pin a fingerprint. A changed existing pin is an explicit re-trust. */
  setPin(key, fingerprint) {
    if (typeof key !== 'string' || !key) {
      throw new Error('setPin requires a non-empty host:port key');
    }
    if (typeof fingerprint !== 'string' || !/^[0-9a-f]{64}$/i.test(fingerprint)) {
      throw new Error('setPin requires a SHA-256 hex fingerprint');
    }
    const pins = this.read();
    pins[key] = fingerprint;
    this.write(pins);
    return true;
  }

  /** Drop a pin so the next connection records whatever the host presents. */
  clearPin(key) {
    const pins = this.read();
    if (Object.prototype.hasOwnProperty.call(pins, key)) {
      delete pins[key];
      this.write(pins);
    }
    return true;
  }
}

module.exports = {
  RdpKnownHostsService,
  rdpKnownHostsPath,
  RDP_KNOWN_HOSTS_FILE,
};
