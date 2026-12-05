/**
 * Telnet Terminal Connector - Plugin version
 *
 * Migrated from src-electron/runtime/connectors/terminal/telnet.js
 */
const { Telnet } = require('telnet-client');
const { StringDecoder } = require('string_decoder');
const { TerminalRuntimeApi } = require('../../../back/src/runtime/interfaces/terminalRuntimeApi');

class TelnetSession extends TerminalRuntimeApi {
  /**
   * @param {object} log
   * @param {object} [config]
   * @param {object} [opts]
   * @param {object|Function} [opts.proxyTunnel] proxy tunnelling capability
   *        injected by the composition root (plugin ctx.proxyTunnel): either a
   *        ProxyService instance or a `(log) => instance` factory. Plugins only
   *        depend on runtime/interfaces/**, so the service is never required
   *        here (2027 layering rule; see issues #271 / #273).
   */
  constructor(log, config, opts = {}) {
    super();
    this.log = log;
    this._initialConfig = config || null;
    this._proxyTunnel = opts.proxyTunnel || null;
    this.client = null;
    this._connected = false;
    // TCP chunks can split a multi-byte UTF-8 char; keep the partial bytes
    // across events instead of decoding each chunk independently.
    this._decoder = new StringDecoder('utf8');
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
        'Telnet proxy: no proxy tunnel service injected (plugin contract: ctx.proxyTunnel)',
      );
    }
    return svc;
  }

  async connect(options = {}) {
    const { proxy, secretRepo, ...connOptions } = options;
    // The constructor config (host/port/credentials from the profile resolver)
    // is the baseline; explicit connect() options win.
    const connConfig = { ...(this._initialConfig || {}), ...connOptions };

    connConfig.negotiationMandatory = false;
    connConfig.timeout = 15000;
    connConfig.loginPrompt = /[Ll]ogin|[Uu]ser(|name)[:\s]*$/i;
    connConfig.passwordPrompt = /[Pp]ass(word|wd)?[:\s]*$/i;

    this.client = new Telnet();
    this._lastError = null;

    // Attach before connect(): the login banner and motd arrive right after
    // the handshake, and a listener added afterwards never sees them.
    this.client.on('data', (data) => {
      this.emit('output', { data: Buffer.isBuffer(data) ? this._decoder.write(data) : String(data) });
    });

    this.client.on('error', (error) => {
      this._lastError = error;
    });

    this.client.on('close', () => {
      this._connected = false;
      const error = this._lastError;
      // Keep the reason instead of a bare { error: null }: headless callers
      // switch on `code`, and "server closed" vs "connection failed" must be
      // distinguishable.
      this.emit('disconnect', {
        error: error ? String((error && error.message) || error) : null,
        code: error ? 'TELNET_CONNECTION_ERROR' : 'TELNET_CLOSED',
      });
    });

    if (proxy && proxy.id) {
      this.log.info(`Telnet session: Using proxy ${proxy.name || proxy.id}`);
      const proxyService = this._proxyService();
      const sock = await proxyService.createProxyConnection(
        proxy,
        connConfig.host,
        connConfig.port || 23,
        secretRepo
      );
      connConfig.sock = sock;
      this.log.info('Telnet session: Proxy tunnel established');
    }

    await this.client.connect(connConfig);
    // telnet-client's extSock path (a proxy socket) sets state='ready' and
    // resolves immediately, but parseData() only drives the login prompts in
    // 'getprompt'. Without this reset a proxied session stalls at "login:".
    if (connConfig.sock && this.client.state === 'ready') {
      this.client.state = 'getprompt';
    }
    this.log.info('Telnet connection established');
    this._connected = true;
  }

  async write(data) {
    if (!this.client) return false;
    try {
      if (this.client.socket) {
        this.client.socket.write(data);
      } else {
        await this.client.send(data);
      }
    } catch (_) {}
    return true;
  }

  async resize(cols, rows) {
  }

  async close() {
    if (this.client) {
      this.client.end();
      this.client = null;
      this._connected = false;
    }
  }

  async exec(command) {
    if (!this._initialConfig && !this.client) throw new Error('No telnet config available for exec');

    const config = this._initialConfig;
    let telnet = this.client;
    let ownsConnection = false;

    if (!telnet) {
      telnet = new Telnet();
      await telnet.connect(config);
      ownsConnection = true;
    }

    if (telnet.state !== 'standby') {
      await new Promise((resolve) => {
        const fallback = setTimeout(resolve, 3000);
        telnet.once('ready', () => { clearTimeout(fallback); resolve(); });
      });
    }

    try {
      return await new Promise((resolve) => {
        let collected = '';
        const onData = (data) => { collected += data.toString(); };
        telnet.on('data', onData);

        const timer = setTimeout(() => {
          telnet.removeListener('data', onData);
          resolve({ stdout: collected, stderr: '', exitCode: 0 });
        }, 15000);

        telnet.socket.write(command + '\r\n', () => {});
      });
    } finally {
      if (ownsConnection) {
        telnet.end();
      }
    }
  }
}

module.exports = { TelnetSession };
