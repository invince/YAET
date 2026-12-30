/**
 * SSH Terminal Connector - Plugin version
 *
 * Migrated from src-electron/runtime/connectors/terminal/ssh.js
 * References core services via relative paths from plugins/ directory.
 */
const { Client } = require('ssh2');
const { StringDecoder } = require('string_decoder');
const { TerminalRuntimeApi } = require('../../../back/src/runtime/interfaces/terminalRuntimeApi');
const { keyInfo } = require('../../../back/src/runtime/interfaces/hostKeyInfo');
const { createStreamCapture } = require('../../../back/src/runtime/interfaces/outputCapture');

/**
 * Emit an 'error' event only when someone is listening.
 *
 * `EventEmitter#emit('error')` with zero listeners THROWS (`ERR_UNHANDLED_ERROR`)
 * and takes the whole process down. The GUI terminal always subscribes, but the
 * MCP/ACP servers drive this connector headlessly (exec/execWithSudo only) and
 * have no 'error' handler — a single failed SSH handshake (wrong password, host
 * down, port closed) used to kill the MCP server mid-session. The failure still
 * reaches the caller through the connect promise, so suppressing the event is
 * safe: it is a notification, not the error transport.
 */
function emitSessionError(session, payload) {
  if (session.listenerCount('error') > 0) session.emit('error', payload);
}

function captureStreams(opts = {}) {
  const spill = opts.spill || null;
  return {
    stdout: createStreamCapture({ maxBytes: opts.maxOutputBytes, sink: spill ? spill.stdout : null }),
    stderr: createStreamCapture({ maxBytes: opts.maxOutputBytes, sink: spill ? spill.stderr : null }),
  };
}

async function capturedResult(capture, exitCode) {
  const out = await capture.stdout.finish();
  const err = await capture.stderr.finish();
  return {
    stdout: out.text,
    stderr: err.text,
    exitCode,
    stdoutMeta: out,
    stderrMeta: err,
  };
}

/**
 * Parse the key-type string from a raw SSH public-key blob (wire format:
 * string key-type, ...). ssh2's hostVerifier only hands us the buffer.
 */
function sshKeyType(raw) {
  try {
    if (!Buffer.isBuffer(raw) || raw.length < 4) return 'unknown';
    const len = raw.readUInt32BE(0);
    if (len <= 0 || len > 64 || raw.length < 4 + len) return 'unknown';
    return raw.slice(4, 4 + len).toString('utf8');
  } catch {
    return 'unknown';
  }
}

// One lightweight, read-only probe per poll. CPU is a cumulative jiffy
// sample diffed between polls; RAM/disk are instantaneous. `df -P` is
// POSIX-stable output and is fed a single path so it can't block on
// unmounted/network filesystems elsewhere.
const METRICS_COMMAND = [
  "awk '/^cpu /{print}' /proc/stat",
  "awk '/^MemTotal:|^MemAvailable:|^MemFree:|^Buffers:|^Cached:/{print}' /proc/meminfo",
  "df -P / 2>/dev/null | tail -n 1",
].join('; ');

function parseKb(line) {
  const m = String(line).match(/(\d+)/);
  return m ? Number(m[1]) : 0;
}

/**
 * Parse the combined METRICS_COMMAND stdout. Returns CPU jiffies (for the
 * caller to diff), plus used-% for RAM and root disk. Fields that could not
 * be determined stay null so the UI can hide them individually.
 */
function parseSystemMetrics(stdout) {
  const out = { cpu: null, mem: null, disk: null, cpuRaw: null };
  if (!stdout) return out;
  const lines = String(stdout).split(/\r?\n/);
  let memTotal = 0, memAvail = 0, memFree = 0, memBuffers = 0, memCached = 0;

  for (const line of lines) {
    if (/^cpu\s/.test(line)) {
      const nums = line.trim().split(/\s+/).slice(1).map(Number).filter((n) => !Number.isNaN(n));
      if (nums.length >= 4) {
        const idle = nums[3] + (nums[4] || 0); // idle + iowait
        const total = nums.slice(0, 8).reduce((a, b) => a + b, 0);
        if (total > 0) out.cpuRaw = { idle, total };
      }
    } else if (line.startsWith('MemTotal:')) memTotal = parseKb(line);
    else if (line.startsWith('MemAvailable:')) memAvail = parseKb(line);
    else if (line.startsWith('MemFree:')) memFree = parseKb(line);
    else if (line.startsWith('Buffers:')) memBuffers = parseKb(line);
    else if (line.startsWith('Cached:')) memCached = parseKb(line);
  }

  if (memTotal > 0) {
    // MemAvailable is absent on very old kernels — fall back to the classic
    // free+buffers+cached approximation.
    const avail = memAvail > 0 ? memAvail : (memFree + memBuffers + memCached);
    out.mem = Math.max(0, Math.min(100, ((memTotal - avail) / memTotal) * 100));
  }

  for (const line of lines) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 6 && /^\d+%$/.test(parts[4])) {
      const totalKb = Number(parts[1]);
      const usedKb = Number(parts[2]);
      if (totalKb > 0) {
        out.disk = Math.max(0, Math.min(100, (usedKb / totalKb) * 100));
        break;
      }
    }
  }

  return out;
}

function quoteShell(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * Build the remote sudo command. Shared by the one-shot `execWithSudo` path
 * and the pooled `execWithSudoOnLiveSession` path so both quote identically.
 */
function buildSudoCommand(command, sudoPassword) {
  const inner = `sh -c ${quoteShell(command)}`;
  return sudoPassword
    ? `printf '%s\\n' ${quoteShell(sudoPassword)} | sudo -S -p '' ${inner}`
    : `sudo -n ${inner}`;
}

/**
 * Agent-visible name for one leg of a connection.
 *
 * The MCP/ACP contract is "the agent may use the remote but never sees its
 * host/user/password", so error messages must identify the profile, not the
 * address. A jumper connection has two legs, so the hop number disambiguates
 * which one presented the key. Falls back to a generic name when the caller
 * never supplied a profile (manual config).
 */
function legLabel(config, hop) {
  const name = config && (config.profileName || config.profileId);
  const base = name ? `profile ${name}` : 'the selected profile';
  return hop ? `${base} (hop ${hop})` : base;
}

function hostKeyError(status, leg, host, port, keyType, base64, cause, label) {
  const info = keyInfo(keyType, base64);
  // Headless protocol-server (MCP/ACP) callers only ever see err.message, so
  // carry the fingerprint in it — the key is pinned out of band via
  // `yaet known-hosts pin --fingerprint <this sha256>`.
  const hint = `; keyType=${keyType} sha256=${info.sha256}`
    + ` (approve via GUI modal or 'yaet known-hosts pin --fingerprint <sha256>')`;
  const who = label || 'the selected profile';
  const err = new Error(
    (status === 'CHANGED'
      ? `SSH host key for ${who} has changed — possible man-in-the-middle attack`
      : `Unknown SSH host key for ${who} (not in known_hosts)`) + hint,
  );
  err.code = status === 'CHANGED' ? 'HOST_KEY_CHANGED' : 'HOST_KEY_UNKNOWN';
  err.details = { status, leg, host, port, ...info };
  if (cause) err.cause = cause;
  return err;
}

/**
 * Give ssh2's stage-tagged handshake failures the `code` the rest of the app
 * switches on: sessionAttach's classifier, the MCP/ACP exec envelope in
 * execShared and sshPool's retry gate all read `err.code`, and an agent only
 * ever sees `result.code` — never the exception.
 *
 * For a refused credential ssh2 only sets `level: 'client-authentication'` and
 * says "All configured authentication methods failed", so headless callers
 * read a refused password as an unclassified transport fault (and sshPool
 * would happily re-dial it). Authentication failure is never transient, so it
 * gets the same code the UI path already uses (`sessionAttach.js`).
 *
 * Only fills in a *missing* code: host-key, ECONN*, ETIMEDOUT and every other
 * existing code pass through untouched.
 */
function classifyHandshakeError(err) {
  if (!err || err.code) return err;
  const message = String(err.message || '');
  if (err.level === 'client-authentication' || /authentication methods failed|authentication failed/i.test(message)) {
    err.code = 'AUTHENTICATION_FAILED';
  }
  return err;
}

class SshTerminalSession extends TerminalRuntimeApi {
  /**
   * @param {object} log
   * @param {object} [sshConfig]
   * @param {object} [opts]
   * @param {object|Function} [opts.proxyTunnel] proxy tunnelling capability
   *        injected by the composition root (plugin ctx.proxyTunnel): either a
   *        ProxyService instance or a `(log) => instance` factory. Plugins only
   *        depend on runtime/interfaces/**, so the service is never required
   *        here (2027 layering rule; see issues #271 / #273).
   * @param {object|Function} [opts.knownHostsService] known_hosts store, same
   *        injection shape (`ctx.knownHostsService`). Stateful — the host owns
   *        the pinned keys, the connector only verifies against them (#272).
   */
  constructor(log, sshConfig, opts = {}) {
    super();
    this.log = log;
    this._initialConfig = sshConfig || null;
    this._proxyTunnel = opts.proxyTunnel || null;
    this._knownHostsInjected = opts.knownHostsService || null;
    this.conn = null;
    this.stream = null;
    this._connected = false;
    this._knownHosts = null;
    this._metricsCpuPrev = null;
    this._shellExitCode = null;
    this._shellExitSignal = null;
    // SSH delivers raw TCP chunks; a multi-byte UTF-8 char can straddle two
    // chunks, so a plain per-chunk toString() corrupts CJK/emoji during heavy
    // output. StringDecoder carries the partial bytes across writes.
    this._decoder = new StringDecoder('utf8');
  }

  /**
   * Resolve the known_hosts store (stateful: owns the pinned keys).
   *
   * Injected by the composition root as `ctx.knownHostsService`; an explicit
   * per-connection `knownHostsSvc` option still wins (used by callers that
   * already hold a service, e.g. the hostkey tools).
   *
   * Fail-closed: with no service there is nothing to verify keys against, so
   * this throws rather than letting the handshake through unpinned. `connect()`
   * builds the hostVerifier before dialling, so the session is refused with a
   * clear error instead of a silent trust-on-first-use.
   */
  _knownHostsSvc() {
    if (this._knownHosts) return this._knownHosts;
    const injected = this._knownHostsInjected;
    const svc = typeof injected === 'function' ? injected(this.log) : injected;
    if (!svc || typeof svc.verify !== 'function') {
      throw new Error(
        'SSH known_hosts: no KnownHostsService injected (plugin contract: ctx.knownHostsService)',
      );
    }
    this._knownHosts = svc;
    return svc;
  }

  /**
   * Resolve the injected proxy tunnel capability.
   *
   * Fail-closed: a session that was asked to go through a proxy but was not
   * given the capability must not silently connect in the clear — it throws
   * instead, so a wiring regression can never bypass the proxy.
   */
  _proxyService() {
    const injected = this._proxyTunnel;
    const svc = typeof injected === 'function' ? injected(this.log) : injected;
    if (!svc || typeof svc.createProxyConnection !== 'function') {
      throw new Error(
        'SSH proxy: no proxy tunnel service injected (plugin contract: ctx.proxyTunnel)',
      );
    }
    return svc;
  }

  /**
   * Pull a fresh known_hosts snapshot before a handshake. The plugin child
   * caches the parsed entries (ssh2's hostVerifier is synchronous), so a key
   * pinned in another process — MCP `yaet_known_hosts pin`, the CLI, or the
   * GUI — would otherwise stay invisible until the child restarts and every
   * connect would fail closed with UNKNOWN. No-op when the injected service is
   * in-process (it already reads the file per call, so it has no refresh()).
   */
  async _refreshKnownHosts() {
    const svc = this._knownHostsSvc();
    if (typeof svc.refresh === 'function') {
      try {
        await svc.refresh();
      } catch (err) {
        this.log.warn('known_hosts refresh failed; keeping cached snapshot:', err);
      }
    }
  }

  /**
   * Build an ssh2 hostVerifier for one leg (target or jumper). Fail-closed:
   * any key that is not pinned in known_hosts (and not the one-shot
   * modal-approved key) records a classified failure and rejects the
   * handshake. The caller turns `collector.failure` into a coded error.
   */
  _buildVerifier(host, port, leg, collector, trustOnce) {
    const svc = this._knownHostsSvc();
    return (key) => {
      const keyType = sshKeyType(key);
      const base64 = Buffer.from(key).toString('base64');
      if (trustOnce && trustOnce.keyType === keyType && trustOnce.base64 === base64) return true;
      let status = 'UNKNOWN';
      try {
        status = svc.verify(host, port, keyType, base64);
      } catch (err) {
        this.log.error(`SSH host-key lookup failed for ${host}, failing closed:`, err);
      }
      if (status === 'MATCH') return true;
      collector.failure = { status, leg, host, port: Number(port) || 22, keyType, base64 };
      return false;
    };
  }

  async connect(options = {}) {
    const merged = { ...(this._initialConfig || {}), ...options };
    const { proxy, secretRepo, initPath, initCmd, rows, cols, id, jumper, trustOnce, knownHostsSvc, noShell, ...sshConfig } = merged;
    if (knownHostsSvc) this._knownHosts = knownHostsSvc;
    // fresh pin snapshot: the child caches entries, the host does not
    await this._refreshKnownHosts();
    const hostKey = {}; // collector for hostVerifier failures (fail-closed)

    // P2: SSH wire-protocol debug is chatty — only attach it when explicitly
    // enabled via SSH_DEBUG=1, and log at debug level (off by default).
    if (process.env.SSH_DEBUG === '1' || process.env.SSH_DEBUG === 'true') {
      sshConfig.debug = (info) => {
        this.log.debug('SSH DEBUG:', info);
      };
    }

    if (proxy && proxy.id) {
      try {
        this.log.info(`SSH session: Using proxy ${proxy.name || proxy.id}`);
        const proxyService = this._proxyService();
        const sock = await proxyService.createProxyConnection(
          proxy,
          sshConfig.host,
          sshConfig.port || 22,
          secretRepo
        );
        sshConfig.sock = sock;
        this.log.info('SSH session: Proxy tunnel established');
      } catch (error) {
        this.log.error('SSH session: Proxy connection failed:', error);
        emitSessionError(this, { error: `Proxy connection failed: ${error.message}` });
        throw error;
      }
    }

    // Bastion/jumper host: connect to the jump host first, then open a
    // direct-tcpip channel (forwardOut) to the final target and dial through it.
    // The jumper leg is host-key verified against known_hosts like any other.
    const usingJumper = !!(jumper && jumper.host && !sshConfig.sock);
    if (usingJumper) {
      try {
        this.log.info(`SSH session: Using jumper ${jumper.host}:${jumper.port || 22}`);
        const sock = await this._openJumperChannel(jumper, sshConfig.host, sshConfig.port || 22, hostKey);
        sshConfig.sock = sock;
        this.log.info('SSH session: Jumper channel established');
      } catch (error) {
        if (error && (error.code === 'HOST_KEY_UNKNOWN' || error.code === 'HOST_KEY_CHANGED')) throw error;
        this.log.error('SSH session: Jumper connection failed:', error);
        this.emit('error', { error: `Jumper connection failed: ${error.message}` });
        throw error;
      }
    }

    if (!sshConfig.hostVerifier) {
      sshConfig.hostVerifier = this._buildVerifier(sshConfig.host, sshConfig.port || 22, 'target', hostKey, trustOnce);
    }

    const labelForLeg = (leg) => (leg === 'jumper'
      ? legLabel(jumper, 1)
      : legLabel(sshConfig, usingJumper ? 2 : null));

    const failHostKey = (err) => {
      if (hostKey.failure) {
        const f = hostKey.failure;
        return hostKeyError(f.status, f.leg, f.host, f.port, f.keyType, f.base64, err, labelForLeg(f.leg));
      }
      return classifyHandshakeError(err);
    };

    return new Promise((resolve, reject) => {
      const conn = new Client();

      conn.on('ready', () => {
        this.log.info('SSH session ready');
        if (noShell) {
          // Pooled exec mode: keep the authenticated connection open without
          // allocating a PTY. Commands run via execOnLiveSession().
          this.conn = conn;
          this._connected = true;
          resolve();
          return;
        }
        const ptyCols = Number(cols) > 0 ? Number(cols) : 80;
        const ptyRows = Number(rows) > 0 ? Number(rows) : 24;
        this.log.info(`SSH pty open requested: cols=${ptyCols} rows=${ptyRows} (raw cols=${cols} rows=${rows})`);
        conn.shell({ term: 'xterm-256color', cols: ptyCols, rows: ptyRows }, (err, stream) => {
          if (err) {
            this.log.error('Error starting shell:', err);
            reject(err);
            return;
          }
          this.log.info('SSH shell started');

          if (initPath) {
            stream.write(`cd ${initPath.replace(/[\r\n]/g, '')}\n`);
          }
          if (initCmd) {
            stream.write(`${initCmd.replace(/[\r\n]/g, '')}\n`);
          }

          stream.on('data', (data) => {
            this.emit('output', { data: Buffer.isBuffer(data) ? this._decoder.write(data) : String(data) });
          });

          if (rows && cols) {
            stream.setWindow(rows, cols, null, null);
          }

          this.conn = conn;
          this.stream = stream;
          this._connected = true;
          stream.on('close', (code, signal) => {
            this._shellExitCode = code == null ? null : code;
            this._shellExitSignal = signal || null;
            this._connected = false;
            this.stream = null;
            this.emit('shellClose', { exitCode: this._shellExitCode, signal: this._shellExitSignal });
          });
          resolve();
        });
      });

      conn.on('error', (err) => {
        this.log.error('SSH session connection error:', err);
        const coded = failHostKey(err);
        emitSessionError(this, { error: `SSH connection error: ${coded.message}`, code: coded.code });
        if (!this._connected) reject(coded);
      });

      conn.on('close', (hadError) => {
        this.log.info(`SSH session closed, hadError: ${hadError}`);
        // A handshake that fails (e.g. host key not yet approved) also closes
        // the socket, but the tab is not really a dropped session — emitting
        // 'disconnect' here flips the tab to "disconnected" and it never
        // recovers on the host-key approve/retry path.
        const wasConnected = this._connected;
        this._connected = false;
        this.conn = null;
        this.stream = null;
        if (wasConnected) {
          this.emit('disconnect', { error: hadError });
        }
      });

      conn.connect(sshConfig);
    });
  }

  /**
   * Authenticate and keep the connection open without opening a shell/PTY.
   * Used by the MCP/ACP SSH connection pool; commands then go through
   * execOnLiveSession() / execWithSudoOnLiveSession().
   */
  async connectForExec(options = {}) {
    return this.connect({ ...options, noShell: true });
  }

  isConnected() {
    return !!(this._connected && this.conn);
  }

  async write(data) {
    if (this.stream) {
      this.stream.write(data);
      return true;
    }
    this.log.info('SSH terminal not connected');
    return false;
  }

  async resize(cols, rows) {
    this.log.info(`SSH pty resize: cols=${cols} rows=${rows} (streamReady=${!!this.stream})`);
    if (this.stream) {
      this.stream.setWindow(rows, cols, null, null);
    }
  }

  async close() {
    if (this.conn) {
      this.log.info('SSH session closing');
      this.conn.end();
      this.conn = null;
      this.stream = null;
      this._connected = false;
    }
    if (this._jumperConn) {
      try { this._jumperConn.end(); } catch { /* ignore */ }
      this._jumperConn = null;
    }
  }

  _connectRaw(config, verifier) {
    return new Promise((resolve, reject) => {
      const conn = new Client();
      let settled = false;
      conn.on('ready', () => { settled = true; resolve(conn); });
      conn.on('error', (err) => { if (!settled) { settled = true; reject(err); } });
      conn.connect(verifier && !config.hostVerifier ? { ...config, hostVerifier: verifier } : config);
    });
  }

  async _openJumperChannel(jumperConfig, targetHost, targetPort, collector = {}) {
    const { proxy, secretRepo, initPath, initCmd, rows, cols, id, jumper, trustOnce, knownHostsSvc, ...clean } = jumperConfig;
    const verifier = this._buildVerifier(clean.host, clean.port || 22, 'jumper', collector, null);
    let jumperConn;
    try {
      jumperConn = await this._connectRaw(clean, verifier);
    } catch (err) {
      if (collector.failure) {
        const f = collector.failure;
        throw hostKeyError(f.status, f.leg, f.host, f.port, f.keyType, f.base64, err, legLabel(jumperConfig, 1));
      }
      throw err;
    }
    this._jumperConn = jumperConn;
    return new Promise((resolve, reject) => {
      jumperConn.forwardOut('127.0.0.1', 0, targetHost, targetPort, (err, stream) => {
        if (err) {
          try { jumperConn.end(); } catch { /* ignore */ }
          this._jumperConn = null;
          reject(err);
          return;
        }
        resolve(stream);
      });
    });
  }

  async exec(command, timeoutSeconds = 30, opts = {}) {
    const config = this._initialConfig;
    if (!config) throw new Error('No SSH config available for exec');

    const merged = { ...config };
    const { proxy, secretRepo, jumper, trustOnce, knownHostsSvc, ...sshConfig } = merged;
    if (knownHostsSvc) this._knownHosts = knownHostsSvc;
    // Non-interactive: no approval modal is possible here, so unknown/changed
    // keys fail closed — the user approves them once via a terminal session.
    const hostKey = {};
    const usingJumper = !!(jumper && jumper.host && !sshConfig.sock);
    const labelForLeg = (leg) => (leg === 'jumper'
      ? legLabel(jumper, 1)
      : legLabel(sshConfig, usingJumper ? 2 : null));
    if (usingJumper) {
      const { proxy: _p, secretRepo: _s, initPath: _a, initCmd: _b, rows: _c, cols: _d, id: _e, jumper: _f, trustOnce: _t, knownHostsSvc: _k, ...clean } = jumper;
      let jumperConn;
      try {
        jumperConn = await this._connectRaw(clean, this._buildVerifier(clean.host, clean.port || 22, 'jumper', hostKey, null));
      } catch (err) {
        if (hostKey.failure) {
          const f = hostKey.failure;
          throw hostKeyError(f.status, f.leg, f.host, f.port, f.keyType, f.base64, err, labelForLeg(f.leg));
        }
        throw err;
      }
      try {
        sshConfig.sock = await new Promise((resolve, reject) => {
          jumperConn.forwardOut('127.0.0.1', 0, sshConfig.host, sshConfig.port || 22, (err, stream) => {
            if (err) reject(err);
            else resolve(stream);
          });
        });
      } catch (err) {
        try { jumperConn.end(); } catch { /* ignore */ }
        throw err;
      }
      // keep jumperConn alive until command finishes; closed in cleanup below
      sshConfig._jumperConn = jumperConn;
    }
    if (!sshConfig.hostVerifier) {
      sshConfig.hostVerifier = this._buildVerifier(sshConfig.host, sshConfig.port || 22, 'target', hostKey, trustOnce);
    }
    const ms = Math.max(1, Number(timeoutSeconds) || 30) * 1000;

    return new Promise((resolve, reject) => {
      const conn = new Client();
      let resolved = false;
      const timeout = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          conn.end();
          reject(new Error(`SSH command timed out after ${Math.floor(ms / 1000)}s`));
        }
      }, ms);

      const cleanup = () => {
        if (!resolved) {
          resolved = true;
          clearTimeout(timeout);
          conn.end();
          if (sshConfig._jumperConn) { try { sshConfig._jumperConn.end(); } catch { /* ignore */ } }
        }
      };

      conn.on('ready', () => {
        conn.exec(command, (err, stream) => {
          if (err) {
            cleanup();
            reject(err);
            return;
          }
          const capture = captureStreams(opts);
          stream.on('close', (code) => {
            cleanup();
            resolve(capturedResult(capture, code));
          });
          stream.on('data', (data) => capture.stdout.push(data));
          stream.stderr.on('data', (data) => capture.stderr.push(data));
        });
      });

      conn.on('error', (err) => {
        if (!resolved) {
          if (hostKey.failure) {
            const f = hostKey.failure;
            cleanup();
            reject(hostKeyError(f.status, f.leg, f.host, f.port, f.keyType, f.base64, err, labelForLeg(f.leg)));
            return;
          }
          cleanup();
          reject(classifyHandshakeError(err));
        }
      });

      const { _jumperConn, ...connectConfig } = sshConfig;
      conn.connect(connectConfig);
    });
  }

  async execWithSudo(command, sudoPassword, timeoutSeconds = 30, opts = {}) {
    const config = this._initialConfig;
    if (!config) throw new Error('No SSH config available for execWithSudo');

    const merged = { ...config };
    const { proxy, secretRepo, jumper, trustOnce, knownHostsSvc, ...sshConfig } = merged;
    if (knownHostsSvc) this._knownHosts = knownHostsSvc;
    const hostKey = {};
    const usingJumper = !!(jumper && jumper.host && !sshConfig.sock);
    const labelForLeg = (leg) => (leg === 'jumper'
      ? legLabel(jumper, 1)
      : legLabel(sshConfig, usingJumper ? 2 : null));
    if (usingJumper) {
      const { proxy: _p2, secretRepo: _s2, initPath: _a2, initCmd: _b2, rows: _c2, cols: _d2, id: _e2, jumper: _f2, trustOnce: _t2, knownHostsSvc: _k2, ...clean2 } = jumper;
      let jumperConn2;
      try {
        jumperConn2 = await this._connectRaw(clean2, this._buildVerifier(clean2.host, clean2.port || 22, 'jumper', hostKey, null));
      } catch (err) {
        if (hostKey.failure) {
          const f = hostKey.failure;
          throw hostKeyError(f.status, f.leg, f.host, f.port, f.keyType, f.base64, err, labelForLeg(f.leg));
        }
        throw err;
      }
      try {
        sshConfig.sock = await new Promise((resolve, reject) => {
          jumperConn2.forwardOut('127.0.0.1', 0, sshConfig.host, sshConfig.port || 22, (err, stream) => {
            if (err) reject(err);
            else resolve(stream);
          });
        });
      } catch (err) {
        try { jumperConn2.end(); } catch { /* ignore */ }
        throw err;
      }
      sshConfig._jumperConn = jumperConn2;
    }
    if (!sshConfig.hostVerifier) {
      sshConfig.hostVerifier = this._buildVerifier(sshConfig.host, sshConfig.port || 22, 'target', hostKey, trustOnce);
    }
    const sudoCmd = buildSudoCommand(command, sudoPassword);
    const ms = Math.max(1, Number(timeoutSeconds) || 30) * 1000;

    return new Promise((resolve, reject) => {
      const conn = new Client();
      let resolved = false;
      const timeout = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          conn.end();
          reject(new Error(`SSH sudo command timed out after ${Math.floor(ms / 1000)}s`));
        }
      }, ms);

      const cleanup = () => {
        if (!resolved) {
          resolved = true;
          clearTimeout(timeout);
          conn.end();
          if (sshConfig._jumperConn) { try { sshConfig._jumperConn.end(); } catch { /* ignore */ } }
        }
      };

      conn.on('ready', () => {
        conn.exec(sudoCmd, (err, stream) => {
          if (err) { cleanup(); reject(err); return; }
          const capture = captureStreams(opts);
          stream.on('close', (code) => {
            cleanup();
            resolve(capturedResult(capture, code));
          });
          stream.on('data', (data) => capture.stdout.push(data));
          stream.stderr.on('data', (data) => capture.stderr.push(data));
        });
      });

      conn.on('error', (err) => {
        if (!resolved) {
          if (hostKey.failure) {
            const f = hostKey.failure;
            cleanup();
            reject(hostKeyError(f.status, f.leg, f.host, f.port, f.keyType, f.base64, err, labelForLeg(f.leg)));
            return;
          }
          cleanup();
          reject(classifyHandshakeError(err));
        }
      });

      const { _jumperConn: _jc2, ...connectConfig2 } = sshConfig;
      conn.connect(connectConfig2);
    });
  }

  /**
   * Run a command on the ALREADY-OPEN connection by opening one more SSH
   * channel. Unlike exec(), this never dials/authenticates again — the
   * metrics poll must not pay a full handshake every few seconds.
   */
  async execOnLiveSession(command, timeoutMs = 8000, opts = {}) {
    if (!this.conn || !this._connected) throw new Error('SSH session is not connected');
    const conn = this.conn;

    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      };
      const timer = setTimeout(
        () => finish(reject, new Error('SSH command timed out')),
        timeoutMs,
      );

      conn.exec(command, (err, stream) => {
        if (err) { finish(reject, err); return; }
        const capture = captureStreams(opts);
        stream.on('data', (data) => capture.stdout.push(data));
        stream.stderr.on('data', (data) => capture.stderr.push(data));
        stream.on('close', (code) => finish(resolve, capturedResult(capture, code)));
        stream.on('error', (e) => finish(reject, e));
      });
    });
  }

  /**
   * Sudo variant of execOnLiveSession: same live connection, no new handshake.
   */
  async execWithSudoOnLiveSession(command, sudoPassword, timeoutMs = 30000, opts = {}) {
    return this.execOnLiveSession(buildSudoCommand(command, sudoPassword), timeoutMs, opts);
  }

  /**
   * Sample CPU/RAM/root-disk usage over the live connection. CPU is a delta
   * between consecutive polls, so the first call returns cpu=null.
   */
  async getSystemMetrics() {
    const result = await this.execOnLiveSession(METRICS_COMMAND);
    const metrics = parseSystemMetrics(result.stdout);

    if (metrics.cpuRaw) {
      const prev = this._metricsCpuPrev;
      this._metricsCpuPrev = metrics.cpuRaw;
      if (prev) {
        const dTotal = metrics.cpuRaw.total - prev.total;
        const dIdle = metrics.cpuRaw.idle - prev.idle;
        if (dTotal > 0) {
          metrics.cpu = Math.max(0, Math.min(100, (1 - dIdle / dTotal) * 100));
        }
      }
      delete metrics.cpuRaw;
    } else {
      this._metricsCpuPrev = null;
    }

    return metrics;
  }
}

module.exports = { SshTerminalSession };
