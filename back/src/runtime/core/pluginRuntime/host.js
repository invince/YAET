/**
 * Main-process side of the plugin runtime (#306 D1-a).
 *
 * One `PluginRuntimeHost` owns one child process. It is the *only* place that
 * decides whether the child may register a channel or use a capability; the
 * child never sees a real `ipcMain`, `webContents`, or secret list.
 *
 * The gate reuses `pluginChannels.checkChannel()` (manifest declaration +
 * crown-jewel denial) and adds the privilege check from the policy action table.
 */

const net = require('net');
const path = require('path');
const { rebuildError, serializeError } = require('./protocol');
const { checkChannel } = require('../pluginChannels');
const { effectForVerb, ENTRY_VERBS, TOOL_VERBS } = require('../../policy/action');
const { ExpressBridge } = require('./expressBridge');
const { RemoteSession } = require('./remoteSession');
const { ConnectorBridge } = require('./connectorBridge');
const { installTerminalBridge } = require('./terminalBridge');
const { planSandbox } = require('./sandbox');
const { recordCapabilityDeny } = require('../../audit/auditLog');

function jsonSnapshot(value) {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return null;
  }
}

function platformSnapshot() {
  const versions = { node: process.versions.node };
  if (process.versions.electron) versions.electron = process.versions.electron;
  if (process.versions.chrome) versions.chrome = process.versions.chrome;
  return { platform: process.platform, arch: process.arch, versions };
}

class PluginRuntimeHost {
  /**
   * @param {object} deps
   * @param {object} deps.log - logger ({info,warn,error,debug})
   * @param {Function} deps.transportFactory - ({entry,args,env}) => transport
   * @param {object} deps.ipcMain - ipcMain-like ({handle,on,removeHandler,removeAllListeners})
   * @param {object} [deps.shell] - Electron shell-like ({openPath})
   * @param {Function} [deps.getSettings] - () => settings value
   * @param {Function} [deps.getSecrets] - () => secret list / {secrets}
   * @param {Function} [deps.getWebContents] - () => webContents-like ({send})
   * @param {object|Function} [deps.terminalMap] - shared Map or getter
   * @param {object|Function} [deps.sessionRegistry] - registry or getter
   * @param {object|Function} [deps.knownHosts] - pinned host-key store or getter (#311)
   * @param {object|Function} [deps.rdpKnownHosts] - RDP cert pin store or getter
   * @param {object|Function} [deps.proxyTunnel] - ProxyService instance/factory (#339-B)
   * @param {object|Function} [deps.proxyService] - proxy-config repo getter ({proxies}) (#339-B)
   * @param {object|Function} [deps.sessionRecorder] - terminal recording registry (C1)
   * @param {Function} [deps.sandboxPlanner] - (opts) => {execArgv, tmpDir, supported}
   */
  constructor({
    log,
    transportFactory,
    ipcMain,
    shell,
    getSettings,
    getSecrets,
    getWebContents,
    expressApp,
    terminalMap,
    sessionRegistry,
    knownHosts,
    rdpKnownHosts,
    proxyTunnel,
    proxyService,
    sessionRecorder,
    connectorRegistry,
    sandboxPlanner,
    ownsPlaceholder,
    onChannelReleased,
    onActivity,
  }) {
    this.log = log;
    this.transportFactory = transportFactory;
    this.ipcMain = ipcMain || null;
    this.shell = shell || null;
    this.getSettings = getSettings || (() => null);
    this.getSecrets = getSecrets || (() => []);
    this.getWebContents = getWebContents || (() => null);
    this.expressApp = typeof expressApp === 'function' ? expressApp : () => expressApp || null;
    this.getTerminalMap = typeof terminalMap === 'function' ? terminalMap : () => terminalMap || null;
    this.getSessionRegistry = typeof sessionRegistry === 'function'
      ? sessionRegistry
      : () => sessionRegistry || null;
    this.getKnownHosts = typeof knownHosts === 'function' ? knownHosts : () => knownHosts || null;
    this.getRdpKnownHosts = typeof rdpKnownHosts === 'function' ? rdpKnownHosts : () => rdpKnownHosts || null;
    this.getProxyTunnel = typeof proxyTunnel === 'function' ? proxyTunnel : () => proxyTunnel || null;
    this.getProxyService = typeof proxyService === 'function' ? proxyService : () => proxyService || null;
    this.getSessionRecorder = typeof sessionRecorder === 'function' ? sessionRecorder : () => sessionRecorder || null;
    this.connectorRegistry = connectorRegistry || null;
    this.planSandbox = typeof sandboxPlanner === 'function' ? sandboxPlanner : planSandbox;
    // #317: with lazy loading the host installs forwarding placeholders before
    // the child exists. When the child then registers the same channel, the
    // placeholder already owns it - absorb the registration instead of
    // double-registering (ipcMain.handle would throw) or refusing it as taken.
    this.ownsPlaceholder = typeof ownsPlaceholder === 'function' ? ownsPlaceholder : () => false;
    this.onChannelReleased = typeof onChannelReleased === 'function' ? onChannelReleased : () => {};
    // #319: idle reaping lives in the manager (it owns the setting and the
    // timer), but only the host sees the traffic. Every message or call in
    // either direction pokes this callback, which restarts the idle clock.
    this.onActivity = typeof onActivity === 'function' ? onActivity : () => {};

    this.plugin = null;
    this.transport = null;
    this.sandboxPlan = null;
    this._channels = new Map(); // channel -> Set<'handle' | 'on'>
    this._pending = new Map(); // call id -> {resolve, reject}
    this._nextId = 0;
    this._expressBridge = null;
    this._connectorBridge = null;
    this._terminal = null;
    this._sessions = new Map(); // id -> RemoteSession
    this._sessionCalls = new Map(); // callId -> {resolve, reject}
    this._nextSessionCall = 0;
    this._tunnels = new Map(); // tunnelId -> {server, upstream, clients:Set, destroy()}
    this._nextTunnel = 0;

    this._readyResolve = null;
    this._readyReject = null;
    this._readySettled = false;
    this._startTimer = null;
    this._exited = false;
    this._stopping = false;
    // #319: set by stop({keepPlaceholders:true}) - the lazy forwarding
    // placeholders are the wake-up path, so a reap must leave them installed
    // (removing them would make the plugin unreachable forever).
    this._keepPlaceholders = false;
  }

  get pid() {
    return this.transport ? this.transport.pid : null;
  }

  get exited() {
    return this._exited;
  }

  _touch() {
    try { this.onActivity(); } catch (_) { /* an idle clock must never break a call */ }
  }

  /**
   * #319: true only when nothing is attached to this child - no session, no
   * in-flight call, no terminal, no express/connector request, no extra
   * renderer subscription. The manager additionally requires that the child has
   * been idle for the configured threshold before it stops it.
   */
  isIdle() {
    if (!this.transport || this._exited || this._stopping) return false;
    if (this._pending.size > 0) return false;
    if (this._sessionCalls.size > 0) return false;
    if (this._sessions.size > 0) return false;
    if (this._terminal && this._terminal.countFor(this.plugin && this.plugin.manifest ? this.plugin.manifest.id : 'unknown') > 0) {
      return false;
    }
    if (this._expressBridge && typeof this._expressBridge.inFlight === 'function'
        && this._expressBridge.inFlight() > 0) {
      return false;
    }
    if (this._connectorBridge && typeof this._connectorBridge.inFlight === 'function'
        && this._connectorBridge.inFlight() > 0) {
      return false;
    }
    if (this._activeSubscriptions() > 0) return false;
    return true;
  }

  /**
   * Renderer listeners on the plugin's `on` channels that are not the lazy
   * placeholder itself. The placeholder is the wake-up mechanism, not a
   * subscriber, so it must not block a reap.
   */
  _activeSubscriptions() {
    if (!this.ipcMain || typeof this.ipcMain.listenerCount !== 'function') return 0;
    let count = 0;
    for (const [channel, kinds] of this._channels) {
      if (!kinds.has('on')) continue;
      const listeners = this.ipcMain.listenerCount(channel) || 0;
      const placeholder = this.ownsPlaceholder(channel) ? 1 : 0;
      count += Math.max(0, listeners - placeholder);
    }
    return count;
  }

  async start(plugin, options = {}) {
    this.plugin = plugin;
    this._exited = false;
    this._stopping = false;
    this._readySettled = false;

    const pluginId = plugin.manifest.id;
    const pluginDir = path.join(plugin.baseDir, pluginId);
    const projectRoot = options.projectRoot || process.cwd();
    const allowedModules = options.allowedModules || plugin.manifest.dependencies || [];
    const entry = path.join(__dirname, 'child.js');
    // Never hand the plugin process the master key: the whole point of the
    // `secrets.*` capability is that main filters by `manifest.secretTypes`,
    // and a child holding YAET_MASTER_KEY could decrypt secrets.json itself.
    const env = { ...process.env, YAET_PLUGIN_ID: pluginId };
    delete env.YAET_MASTER_KEY;
    delete env.YAET_MASTER_KEY_FILE;

    const plan = this.planSandbox({
      pluginId,
      pluginDir,
      projectRoot,
      extraRead: options.readPaths || [],
      allowAddons: options.allowAddons === true,
      allowChildProcess: options.allowChildProcess === true,
    });
    this.sandboxPlan = plan;

    this.transport = this.transportFactory({
      entry, args: [], env, execArgv: plan.execArgv,
    });
    this.transport.onMessage((msg) => this._onMessage(msg));
    this.transport.onStderr((text) => {
      this.log.warn(`[pluginRuntime] ${pluginId} stderr: ${String(text).trim()}`);
    });
    this.transport.onExit((code, signal) => this._onExit(code, signal));

    const terminalMap = this.getTerminalMap();
    this._terminal = terminalMap
      ? installTerminalBridge(terminalMap, {
        onInputMissing: (id, err) => this.log.warn(
          `[pluginRuntime] ${pluginId} terminal input for ${id} failed: ${(err && err.message) || err}`,
        ),
      })
      : null;

    this._connectorBridge = this.connectorRegistry
      ? new ConnectorBridge({
        pluginId,
        declaredType: plugin.manifest.profileType,
        registry: this.connectorRegistry,
        sendToChild: (msg) => this.transport.send(msg),
        log: this.log,
      })
      : null;

    const app = this.expressApp();
    this._expressBridge = app
      ? new ExpressBridge({
        expressApp: app,
        log: this.log,
        pluginId,
        sendToChild: (msg) => this.transport.send(msg),
      })
      : null;

    const ready = new Promise((resolve, reject) => {
      this._readyResolve = resolve;
      this._readyReject = reject;
    });

    this._startTimer = setTimeout(() => {
      this._settleReady(Object.assign(
        new Error(`Plugin '${pluginId}' did not become ready within 10000ms`),
        { code: 'PLUGIN_RUNTIME_TIMEOUT' },
      ));
    }, 10000);

    this.transport.send({
      t: 'init',
      pluginId,
      pluginDir,
      projectRoot,
      manifest: plugin.manifest,
      modules: allowedModules,
      source: plugin.source || 'external',
    });

    try {
      await ready;
      plugin.loaded = true;
      plugin.module = null;
      this.log.info(`[pluginRuntime] ${pluginId} ready (pid ${this.pid})`);
      return this;
    } catch (err) {
      plugin.loaded = false;
      try { this.transport.kill('SIGKILL'); } catch {}
      if (this._expressBridge) {
        this._expressBridge.dispose();
        this._expressBridge = null;
      }
      throw err;
    } finally {
      if (this._startTimer) {
        clearTimeout(this._startTimer);
        this._startTimer = null;
      }
    }
  }

  async stop(options = {}) {
    const transport = this.transport;
    if (!transport) return;
    this._stopping = true;
    this._keepPlaceholders = options.keepPlaceholders === true;

    if (!this._exited) {
      let timer = null;
      const timeout = new Promise((resolve) => {
        timer = setTimeout(resolve, 2000);
      });
      const exited = new Promise((resolve) => transport.onExit(() => resolve()));
      try {
        transport.send({ t: 'shutdown' });
      } catch {}
      await Promise.race([exited, timeout]);
      if (timer) clearTimeout(timer);
    }

    try { transport.kill('SIGKILL'); } catch {}
    this._destroyAllTunnels();
    this._cleanupChannels();
    if (this._expressBridge) {
      this._expressBridge.dispose();
      this._expressBridge = null;
    }
    this._cleanupTerminalAndSessions();
    if (this._connectorBridge) {
      this._connectorBridge.dispose();
      this._connectorBridge = null;
    }
    this.transport = null;
    this._keepPlaceholders = false;
  }

  /**
   * Terminal proxy entry point used by `terminalBridge` (the bridge passes
   * `this` as the host). `terminal.*` messages carry their own `id`.
   */
  call(method, payload) {
    if (typeof method === 'string' && method.startsWith('terminal.')) {
      this._touch();
      try {
        this.transport.send({ t: method, ...(payload || {}) });
        return Promise.resolve();
      } catch (err) {
        return Promise.reject(err);
      }
    }
    return Promise.reject(new Error(`Unknown plugin runtime call: ${method}`));
  }

  _callSession(id, method, args) {
    this._touch();
    const callId = String(this._nextSessionCall++);
    return new Promise((resolve, reject) => {
      this._sessionCalls.set(callId, { resolve, reject });
      try {
        this.transport.send({ t: 'session.call', id, callId, method, args });
      } catch (err) {
        this._sessionCalls.delete(callId);
        reject(err);
      }
    });
  }

  callIn(kind, channel, data, event) {
    this._touch();
    const id = String(this._nextId++);
    return new Promise((resolve, reject) => {
      this._pending.set(id, { resolve, reject });
      try {
        this.transport.send({ t: 'ipc.call', id, kind, channel, data, event });
      } catch (err) {
        this._pending.delete(id);
        reject(err);
      }
    });
  }

  // ── inbound messages ─────────────────────────────────────────────────
  _onMessage(msg) {
    this._touch();
    // #339: a plugin must never take the host down. Anything thrown while
    // handling a child message (a subscriber callback, a bridge) is logged
    // here at the boundary instead of becoming an uncaughtException in the
    // transport's `message` listener - the difference between a dropped
    // event and a dead MCP/ACP stdio process.
    try {
      this._onMessageInner(msg);
    } catch (err) {
      this.log.warn(
        `[pluginRuntime] ${(this.plugin && this.plugin.manifest && this.plugin.manifest.id) || 'unknown'} `
        + `message handler failed for '${msg && msg.t}': ${(err && err.message) || err}`,
      );
    }
  }

  _onMessageInner(msg) {
    switch (msg.t) {
      case 'ready':
        this._settleReady();
        break;
      case 'sandbox.status':
        this._onSandboxStatus(msg);
        break;
      case 'log':
        this._writeLog(msg.level, msg.parts);
        break;
      case 'fatal':
        this._onFatal(msg);
        break;
      case 'cap':
        // _onCap handles its own errors and replies; this catch is the last
        // resort so a cap failure can never surface as unhandledRejection.
        this._onCap(msg).catch((err) => {
          this.log.warn(`[pluginRuntime] cap handler failed: ${(err && err.message) || err}`);
        });
        break;
      case 'ipc.register':
        this._onRegister(msg);
        break;
      case 'ipc.call.result':
        this._onCallResult(msg);
        break;
      case 'express.register':
        this._onExpressRegister(msg);
        break;
      case 'terminal.register':
        this._onTerminalRegister(msg);
        break;
      case 'terminal.unregister':
        if (this._terminal) this._terminal.release(msg.id);
        break;
      case 'session.register':
        this._onSessionRegister(msg);
        break;
      case 'session.unregister':
        this._onSessionUnregister(msg.id);
        break;
      case 'session.event':
        this._onSessionEvent(msg);
        break;
      case 'session.call.result':
        this._onSessionCallResult(msg);
        break;
      case 'connector.register': {
        if (this._connectorBridge) {
          const verdict = this._connectorBridge.registerType(msg.type);
          if (!verdict.ok) {
            const pluginId = this.plugin && this.plugin.manifest ? this.plugin.manifest.id : 'unknown';
            this.log.warn(`[pluginRuntime] ${pluginId} connector refused: ${verdict.code}`);
          }
        }
        break;
      }
      case 'connector.created':
        if (this._connectorBridge) this._connectorBridge.handleCreated(msg);
        break;
      case 'connector.call.result':
        if (this._connectorBridge) this._connectorBridge.handleCallResult(msg);
        break;
      case 'connector.event':
        if (this._connectorBridge) this._connectorBridge.handleEvent(msg);
        break;
      case 'express.result':
      case 'express.chunk':
      case 'express.chunkEnd':
      case 'express.failed':
        if (this._expressBridge) this._expressBridge.handleResponse(msg);
        break;
      default:
        this.log.warn(`[pluginRuntime] unknown message from child: ${msg.t}`);
    }
  }

  _settleReady(err) {
    if (this._readySettled) return;
    this._readySettled = true;
    if (this._startTimer) {
      clearTimeout(this._startTimer);
      this._startTimer = null;
    }
    if (err) this._readyReject(err);
    else this._readyResolve();
  }

  _writeLog(level, parts) {
    const fn = this.log && (this.log[level] || this.log.info);
    if (typeof fn === 'function') {
      // Call through the logger so `this._log` resolves (unbound calls crash
      // the whole MCP/ACP process with "Cannot read properties of undefined").
      fn.apply(this.log, Array.isArray(parts) ? parts : [parts]);
    }
  }

  _onSandboxStatus(msg) {
    const pluginId = this.plugin && this.plugin.manifest ? this.plugin.manifest.id : 'unknown';
    const sandboxed = !!msg.sandboxed;
    if (this.plugin) this.plugin.sandboxed = sandboxed;
    if (!sandboxed) {
      this.log.error(
        `[pluginRuntime] ${pluginId} is running WITHOUT the permission model — file access is unrestricted`,
      );
    }
  }

  _onFatal(msg) {
    const error = rebuildError(msg.error, 'Plugin bootstrap failed', 'PLUGIN_RUNTIME_START_FAILED');
    const code = (msg.error && msg.error.code) === 'PLUGIN_RUNTIME_TIMEOUT'
      ? 'PLUGIN_RUNTIME_TIMEOUT'
      : 'PLUGIN_RUNTIME_START_FAILED';
    const pluginId = this.plugin && this.plugin.manifest ? this.plugin.manifest.id : 'unknown';
    this.log.error(`[pluginRuntime] ${pluginId} fatal: ${error.message}`);
    this._settleReady(Object.assign(error, { code }));
  }

  async _onCap(msg) {
    const reply = (ok, value, error) => {
      try {
        this.transport.send({ t: 'cap.result', id: msg.id, ok, value, error });
      } catch {}
    };

    try {
      const args = Array.isArray(msg.args) ? msg.args : [];
      switch (msg.cap) {
        case 'log.write':
          this._writeLog(args[0], args[1] || []);
          return reply(true, null);

        case 'shell.openPath': {
          if (!this.shell || typeof this.shell.openPath !== 'function') {
            return reply(false, undefined, {
              code: 'PLUGIN_CAPABILITY_UNAVAILABLE',
              message: 'shell is not available in this host',
            });
          }
          const result = await this.shell.openPath(args[0]);
          return reply(true, result);
        }

        case 'webContents.send':
          return this._sendToWebContents(args[0], args[1], reply);

        case 'secrets.list':
          return reply(true, { secrets: this._filteredSecrets() });

        case 'secrets.findOne': {
          const query = (args[0] && typeof args[0] === 'object') ? args[0] : {};
          const found = this._filteredSecrets().find((secret) => (
            (query.id !== undefined && secret.id === query.id)
            || (query.name !== undefined && secret.name === query.name)
          )) || null;
          return reply(true, { secret: found });
        }

        // #311: the ssh connector verifies the presented host key against the
        // pinned store the host owns. Without this the child had a stub and the
        // handshake could never be trusted, so the session never opened.
        case 'knownHosts': {
          const raw = this.getKnownHosts();
          // The composition root may hand over the service or a getter for it.
          const svc = typeof raw === 'function' ? raw() : raw;
          if (!svc || typeof svc[msg.method] !== 'function') {
            return reply(false, undefined, {
              code: 'PLUGIN_CAPABILITY_UNAVAILABLE',
              message: `known_hosts store has no ${msg.method}()`,
            });
          }
          const value = await svc[msg.method](...args);
          return reply(true, value);
        }

        // RDP certificate pins (TOFU): the RDP backend cannot write the config
        // dir under the permission model, so main owns rdp_known_hosts.json.
        case 'rdpKnownHosts': {
          const raw = this.getRdpKnownHosts();
          const svc = typeof raw === 'function' ? raw() : raw;
          if (!svc || typeof svc[msg.method] !== 'function') {
            return reply(false, undefined, {
              code: 'PLUGIN_CAPABILITY_UNAVAILABLE',
              message: `rdpKnownHosts store has no ${msg.method}()`,
            });
          }
          const value = await svc[msg.method](...args);
          return reply(true, value);
        }

        // #339-B: a plugin that needs a proxied connection asks main to open
        // the tunnel. ProxyService returns a live socket, which cannot cross
        // the process boundary, so main terminates it on a one-shot local
        // forwarding endpoint and hands the child {host, port} - the child
        // dials its own socket to that endpoint and ssh2/telnet use it as
        // `sock` exactly as they would the in-process socket.
        case 'proxyTunnel': {
          if (msg.method !== 'createProxyConnection') {
            return reply(false, undefined, {
              code: 'PLUGIN_CAPABILITY_NOT_IMPLEMENTED',
              message: `proxyTunnel has no method '${msg.method}' in the process runtime`,
            });
          }
          const [proxy, targetHost, targetPort] = args;
          const value = await this._createProxyTunnelEndpoint(proxy, targetHost, targetPort);
          return reply(true, value);
        }

        case 'proxyService': {
          const raw = this.getProxyService();
          const svc = typeof raw === 'function' ? raw() : raw;
          const proxies = svc && Array.isArray(svc.proxies) ? svc.proxies : [];
          return reply(true, { proxies: jsonSnapshot(proxies) || [] });
        }

        case 'settings.get':
          return reply(true, jsonSnapshot(this.getSettings()));

        case 'platform.get':
          return reply(true, platformSnapshot());

        default: {
          const pluginId = this.plugin && this.plugin.manifest ? this.plugin.manifest.id : 'unknown';
          recordCapabilityDeny({ pluginId, surface: 'capability', name: msg.cap, code: 'PLUGIN_CAPABILITY_UNKNOWN', message: `Unknown plugin capability: ${msg.cap}` });
          this.log.warn(
            `[pluginRuntime] ${pluginId} requested unknown capability '${msg.cap}' `
            + '(PLUGIN_CAPABILITY_UNKNOWN)',
          );
          return reply(false, undefined, {
            code: 'PLUGIN_CAPABILITY_UNKNOWN',
            message: `Unknown plugin capability: ${msg.cap}`,
          });
        }
      }
    } catch (err) {
      // #337: cap failures keep their code/details on the way back too.
      return reply(false, undefined, serializeError(err, 'PLUGIN_CAPABILITY_FAILED'));
    }
  }

  _resolveProxyTunnelService() {
    const raw = this.getProxyTunnel();
    const svc = typeof raw === 'function' ? raw(this.log) : raw;
    if (!svc || typeof svc.createProxyConnection !== 'function') {
      throw Object.assign(
        new Error('proxyTunnel is not available in this host (no ProxyService injected)'),
        { code: 'PLUGIN_CAPABILITY_NOT_IMPLEMENTED' },
      );
    }
    return svc;
  }

  async _createProxyTunnelEndpoint(proxy, targetHost, targetPort) {
    const svc = this._resolveProxyTunnelService();
    if (!proxy || !targetHost || !targetPort) {
      throw Object.assign(
        new Error('proxyTunnel.createProxyConnection requires proxy, targetHost and targetPort'),
        { code: 'PLUGIN_CAPABILITY_NOT_IMPLEMENTED' },
      );
    }
    // The child cannot hand main its secretRepo function; main resolves the
    // proxy secret from its own (manifest-filtered) secret list instead.
    const secretRepo = () => ({ secrets: this._filteredSecrets() });
    const upstream = await svc.createProxyConnection(proxy, targetHost, targetPort, secretRepo);
    if (!upstream || typeof upstream.pipe !== 'function') {
      throw Object.assign(
        new Error('ProxyService did not return a usable tunnel socket'),
        { code: 'PLUGIN_CAPABILITY_NOT_IMPLEMENTED' },
      );
    }

    const tunnelId = String(this._nextTunnel++);
    const clients = new Set();
    let destroyed = false;
    const destroy = () => {
      if (destroyed) return;
      destroyed = true;
      this._tunnels.delete(tunnelId);
      try { server.close(); } catch {}
      for (const client of clients) { try { client.destroy(); } catch {} }
      clients.clear();
      try { upstream.destroy(); } catch {}
    };
    const server = net.createServer((client) => {
      clients.add(client);
      client.pipe(upstream);
      upstream.pipe(client);
      const done = () => {
        clients.delete(client);
        destroy();
      };
      client.once('close', done);
      client.once('error', done);
      upstream.once('close', done);
      upstream.once('error', done);
    });
    this._tunnels.set(tunnelId, { server, upstream, clients, destroy });

    await new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener('listening', onListening);
        destroy();
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(0, '127.0.0.1');
    });

    const address = server.address();
    return { tunnelId, host: address.address, port: address.port };
  }

  _destroyAllTunnels() {
    for (const tunnel of [...this._tunnels.values()]) {
      try { tunnel.destroy(); } catch {}
    }
    this._tunnels.clear();
  }

  _sendToWebContents(channel, payload, reply) {
    const ipc = (this.plugin && this.plugin.manifest && this.plugin.manifest.ipc) || {};
    const declared = Array.isArray(ipc.send) ? ipc.send : [];
    // Channels the *host* owns and the renderer already listens on. A terminal
    // plugin streams its output on `terminal.output` and reports failures on
    // `error`; those are not the plugin's own channel names, so no manifest
    // declares them. They only reach the app window's terminal/notification
    // components - they cannot mutate anything - so they stay allowed.
    // `ssh.hostkey.prompt` is the same kind of channel: the renderer's host-key
    // dialog listens on it, no plugin invents the name.
    const HOST_RENDERER_CHANNELS = new Set(['terminal.output', 'error', 'ssh.hostkey.prompt']);
    const pluginId = this.plugin && this.plugin.manifest ? this.plugin.manifest.id : 'unknown';
    if (!declared.includes(channel) && !HOST_RENDERER_CHANNELS.has(channel)) {
      this.log.warn(
        `[pluginRuntime] ${pluginId} denied webContents.send('${channel}'): `
        + 'not declared in manifest.ipc.send (PLUGIN_SEND_DENIED)',
      );
      return reply(false, undefined, {
        code: 'PLUGIN_SEND_DENIED',
        message: `Channel '${channel}' is not declared in manifest.ipc.send`,
      });
    }
    const webContents = this.getWebContents();
    if (!webContents || typeof webContents.send !== 'function') {
      // Silent here meant a plugin's terminal output vanished with no trace at
      // all; the plugin cannot see the failure either (its `send` is fire-and-
      // forget). Say it out loud.
      this.log.warn(`[pluginRuntime] ${pluginId} dropped webContents.send('${channel}'): no webContents (PLUGIN_WEB_CONTENTS_UNAVAILABLE)`);
      return reply(false, undefined, {
        code: 'PLUGIN_WEB_CONTENTS_UNAVAILABLE',
        message: 'No webContents available to send to',
      });
    }
    // C1: a terminal plugin streams what the user sees on this channel, so a
    // recording started for the session id captures it here.
    if (channel === 'terminal.output' && payload && payload.id != null) {
      const recorder = this.getSessionRecorder();
      if (recorder) recorder.output(String(payload.id), payload.data);
    }
    webContents.send(channel, payload);
    return reply(true, null);
  }

  _filteredSecrets() {
    const raw = this.getSecrets();
    const list = Array.isArray(raw)
      ? raw
      : (raw && Array.isArray(raw.secrets) ? raw.secrets : []);
    const allowed = new Set((this.plugin && this.plugin.manifest && this.plugin.manifest.secretTypes) || []);
    if (allowed.size === 0) return [];
    return list.filter((secret) => secret && allowed.has(secret.type));
  }

  _onRegister(msg) {
    const plugin = this.plugin;
    const pluginId = plugin && plugin.manifest ? plugin.manifest.id : 'unknown';
    const { id, kind, channel } = msg;
    const manifest = plugin ? plugin.manifest : null;
    // Wire kinds are handle/on; the manifest/policy gate speaks invoke/on.
    const gateKind = kind === 'handle' ? 'invoke' : 'on';

    let verdict = checkChannel({ pluginId, manifest, kind: gateKind, channel });
    // `manifest.ipc.send` describes what the *renderer* sends, and the plugin
    // answers those with `ipcMain.on` — the in-process path accepts the union of
    // send/invoke/on, so refusing a `send`-declared channel here would break
    // plugins that work in `inproc` (docker-terminal declares exactly that).
    if (!verdict.ok && kind === 'on') {
      verdict = checkChannel({ pluginId, manifest, kind: 'send', channel });
    }
    if (!verdict.ok) {
      recordCapabilityDeny({ pluginId, surface: 'channel', name: `${kind}:${channel}`, code: verdict.code, message: verdict.message });
      this.log.warn(
        `[pluginRuntime] ${pluginId} refused ${kind}:${channel} (${verdict.code})`,
      );
      this._replyRegister(id, false, { code: verdict.code, message: verdict.message });
      return;
    }

    const verb = ENTRY_VERBS[channel] || TOOL_VERBS[channel];
    if (effectForVerb(verb) === 'privilege') {
      recordCapabilityDeny({ pluginId, surface: 'channel', name: `${kind}:${channel}`, code: 'PLUGIN_CHANNEL_FORBIDDEN', message: `Channel '${channel}' is a privilege action` });
      this.log.warn(
        `[pluginRuntime] ${pluginId} refused ${kind}:${channel}: privilege channel`,
      );
      this._replyRegister(id, false, {
        code: 'PLUGIN_CHANNEL_FORBIDDEN',
        message: `Channel '${channel}' is a privilege action`,
      });
      return;
    }

    if (!this.ipcMain) {
      this._replyRegister(id, false, {
        code: 'PLUGIN_IPC_UNAVAILABLE',
        message: 'No ipcMain available in this host',
      });
      return;
    }

    // #317: the lazy placeholder already registered this channel on the
    // plugin's behalf. Record every kind the placeholder installed (so cleanup
    // releases all of them) and accept.
    const owned = this.ownsPlaceholder(channel);
    if (owned) {
      const kinds = this._channels.get(channel) || new Set();
      const installed = owned.kinds instanceof Set ? owned.kinds : new Set([kind]);
      for (const installedKind of installed) kinds.add(installedKind);
      this._channels.set(channel, kinds);
      this._replyRegister(id, true);
      return;
    }

    // A plugin may only listen on channels nobody else already owns. Without
    // this, a manifest declaring `on: ['session.open.terminal.ssh']` would
    // receive the data the *bundled* ssh plugin gets — including whatever the
    // renderer sends along with it — and `ipcMain.on` has no ownership check.
    if (kind === 'on' && typeof this.ipcMain.listenerCount === 'function'
        && this.ipcMain.listenerCount(channel) > 0) {
      this.log.warn(`[pluginRuntime] ${pluginId} refused on:${channel}: channel already has listeners (PLUGIN_CHANNEL_TAKEN)`);
      this._replyRegister(id, false, {
        code: 'PLUGIN_CHANNEL_TAKEN',
        message: `Channel '${channel}' already has listeners — a plugin may not eavesdrop on it`,
      });
      return;
    }

    try {
      if (kind === 'handle') {
        this.ipcMain.handle(channel, (event, data) => this.callIn(
          'invoke',
          channel,
          data,
          { webContentsId: event && event.sender ? event.sender.id : undefined },
        ));
      } else {
        this.ipcMain.on(channel, (event, data) => {
          this.callIn('on', channel, data, {
            webContentsId: event && event.sender ? event.sender.id : undefined,
          }).catch((err) => {
            this.log.warn(`[pluginRuntime] ${pluginId} on(${channel}) failed: ${err.message}`);
          });
        });
      }
      // A channel can be used both ways (handle + on). Keying by channel alone
      // dropped one of the two, so cleanup left a handler pointing at a dead
      // child after the plugin exited.
      const kinds = this._channels.get(channel) || new Set();
      kinds.add(kind);
      this._channels.set(channel, kinds);
      this._replyRegister(id, true);
    } catch (err) {
      this._replyRegister(id, false, {
        code: 'PLUGIN_CHANNEL_REGISTER_FAILED',
        message: err.message,
      });
    }
  }

  _replyRegister(id, ok, error) {
    try {
      this.transport.send({ t: 'ipc.register.result', id, ok, error });
    } catch {}
  }

  _onTerminalRegister(msg) {
    if (!this._terminal) {
      const pluginId = this.plugin && this.plugin.manifest ? this.plugin.manifest.id : 'unknown';
      this.log.warn(`[pluginRuntime] ${pluginId} registered a terminal with no terminalMap`);
      return;
    }
    const pluginId = this.plugin && this.plugin.manifest ? this.plugin.manifest.id : 'unknown';
    this._terminal.claim(msg.id, pluginId, this, msg.meta || {});
  }

  _onSessionRegister(msg) {
    const pluginId = this.plugin && this.plugin.manifest ? this.plugin.manifest.id : 'unknown';
    const registry = this.getSessionRegistry();
    if (!registry) {
      this.log.warn(`[pluginRuntime] ${pluginId} registered a session with no sessionRegistry`);
      return;
    }
    if (this._sessions.has(msg.id)) this._onSessionUnregister(msg.id);

    const proxy = new RemoteSession({
      id: msg.id,
      type: msg.type,
      owner: msg.owner,
      host: {
        call: (method, args) => this._callSession(msg.id, method, args),
        warn: (message) => this.log.warn(`[pluginRuntime] ${pluginId} ${message}`),
      },
    });
    this._sessions.set(msg.id, proxy);
    registry.register(msg.id, msg.type, msg.owner, proxy);
  }

  _onSessionUnregister(id) {
    this._sessions.delete(id);
    const registry = this.getSessionRegistry();
    if (registry) registry.unregister(id);
  }

  _onSessionEvent(msg) {
    const proxy = this._sessions.get(msg.id);
    if (!proxy) return;
    try {
      proxy.emit(msg.name, msg.payload);
    } catch (err) {
      // EventEmitter re-throws `error` when nobody is listening. A plugin's
      // session must not take the main process down for that; surface it.
      if (msg.name !== 'error') throw err;
      const pluginId = this.plugin && this.plugin.manifest ? this.plugin.manifest.id : 'unknown';
      this.log.warn(
        `[pluginRuntime] ${pluginId} session ${msg.id} error: `
        + `${(msg.payload && msg.payload.error) || (err && err.message) || 'unknown error'}`,
      );
    }
  }

  _onSessionCallResult(msg) {
    const pending = this._sessionCalls.get(msg.callId);
    if (!pending) return;
    this._sessionCalls.delete(msg.callId);
    if (msg.ok) {
      pending.resolve(msg.value);
      return;
    }
    const error = rebuildError(msg.error, 'Plugin session call failed', undefined);
    pending.reject(error);
  }

  _onExpressRegister(msg) {
    const reply = (ok, error) => {
      try {
        this.transport.send({ t: 'express.register.result', id: msg.id, ok, error });
      } catch {}
    };
    if (!this._expressBridge) {
      const pluginId = this.plugin && this.plugin.manifest ? this.plugin.manifest.id : 'unknown';
      this.log.warn(`[pluginRuntime] ${pluginId} registered an express route with no express app`);
      reply(false, {
        code: 'PLUGIN_EXPRESS_UNAVAILABLE',
        message: 'No express app available in this host',
      });
      return;
    }
    this._expressBridge.registerRoute({
      method: msg.method,
      path: msg.path,
      reply,
    });
  }

  _onCallResult(msg) {
    const pending = this._pending.get(msg.id);
    if (!pending) return;
    this._pending.delete(msg.id);
    if (msg.ok) {
      pending.resolve(msg.value);
      return;
    }
    const error = rebuildError(msg.error, 'Plugin call failed', undefined);
    pending.reject(error);
  }

  _onExit(code, signal) {
    if (this._exited) return;
    this._exited = true;
    const pluginId = this.plugin && this.plugin.manifest ? this.plugin.manifest.id : 'unknown';
    // A shutdown we asked for is info; anything else is an error worth seeing.
    const logAt = this._stopping ? (this.log.info || this.log.error) : this.log.error;
    logAt.call(this.log, `[pluginRuntime] ${pluginId} exited: ${code}`);
    this._destroyAllTunnels();
    this._cleanupChannels();
    if (this._expressBridge) {
      this._expressBridge.dispose();
      this._expressBridge = null;
    }

    for (const [, pending] of this._pending) {
      pending.reject(Object.assign(
        new Error(`Plugin '${pluginId}' exited`),
        { code: 'PLUGIN_RUNTIME_EXITED' },
      ));
    }
    this._pending.clear();

    this._cleanupTerminalAndSessions();
    if (this._connectorBridge) {
      this._connectorBridge.dispose();
      this._connectorBridge = null;
    }

    this._settleReady(Object.assign(
      new Error(`Plugin '${pluginId}' exited before ready`),
      { code: 'PLUGIN_RUNTIME_START_FAILED' },
    ));
  }

  _cleanupTerminalAndSessions() {
    const pluginId = this.plugin && this.plugin.manifest ? this.plugin.manifest.id : 'unknown';
    if (this._terminal) this._terminal.releaseAllFor(pluginId);

    const registry = this.getSessionRegistry();
    for (const id of [...this._sessions.keys()]) {
      if (registry) registry.unregister(id);
    }
    this._sessions.clear();

    for (const [, pending] of this._sessionCalls) {
      pending.reject(Object.assign(
        new Error(`Plugin '${pluginId}' exited`),
        { code: 'PLUGIN_RUNTIME_EXITED' },
      ));
    }
    this._sessionCalls.clear();
  }

  _cleanupChannels() {
    if (this.ipcMain) {
      for (const [channel, kinds] of this._channels) {
        // #319: during a reap the placeholder stays - it is what starts the
        // plugin again. Anything else this child registered is torn down.
        if (this._keepPlaceholders && this.ownsPlaceholder(channel)) continue;
        try {
          if (kinds.has('handle')) this.ipcMain.removeHandler(channel);
          if (kinds.has('on')) this.ipcMain.removeAllListeners(channel);
        } catch {}
        try { this.onChannelReleased(channel); } catch {}
      }
    }
    this._channels.clear();
    if (this.plugin) this.plugin.loaded = false;
  }
}

module.exports = { PluginRuntimeHost };
