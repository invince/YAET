/**
 * Plugin child bootstrap (#306 D1-a).
 *
 * One external plugin = one process. This file is forked/utilityProcess-forked
 * by `host.js`, installs the capability shims, builds the 13-key context, then
 * `require()`s the plugin backend. It never touches Electron: electron requires
 * are intercepted and answered with a shim whose `ipcMain`/`shell` are RPC stubs.
 *
 * Everything the plugin can reach from here either runs in this process (fs,
 * net, …) or becomes a `cap` request the main process decides on.
 */

const net = require('net');
const path = require('path');
const Module = require('module');
const { encode, decode } = require('./protocol');
const { createExpressApp } = require('./expressShim');
const { createTerminalMap } = require('./terminalShim');
const { createSessionRegistry, createRuntimeAPI, createConnectorHost } = require('./sessionShim');

const CAPABILITY_NOT_IMPLEMENTED = 'PLUGIN_CAPABILITY_NOT_IMPLEMENTED';

let messageId = 0;
function nextId() {
  return String(messageId++);
}

function send(msg) {
  const encoded = encode(msg);
  if (process.parentPort && typeof process.parentPort.postMessage === 'function') {
    process.parentPort.postMessage(encoded);
    return;
  }
  if (typeof process.send === 'function') {
    process.send(encoded);
    return;
  }
  throw new Error('Plugin runtime has no IPC channel to the main process');
}

function safeSend(msg) {
  try {
    send(msg);
  } catch {}
}

// ── pending request/response tables ────────────────────────────────────
const pendingCaps = new Map();
const pendingRegistrations = new Map();
const pendingRoutes = new Map(); // express.register id -> {method, path}
let expressHandle = null;
let terminalHandle = null;
let sessionHandle = null;
let connectorHandle = null;

function normalizeError(value) {
  if (value instanceof Error) return value;
  const err = new Error((value && value.message) || String(value || 'Plugin capability failed'));
  if (value && value.code !== undefined) err.code = value.code;
  // #337: capability failures keep their structured payload on the way back.
  if (value && value.details !== undefined) err.details = value.details;
  if (value && value.cause !== undefined) err.cause = value.cause;
  return err;
}

function capRequest(cap, method, args) {
  const id = nextId();
  return new Promise((resolve, reject) => {
    pendingCaps.set(id, { resolve, reject });
    send({ t: 'cap', id, cap, method, args });
  });
}

function onCapResult(msg) {
  const pending = pendingCaps.get(msg.id);
  if (!pending) return;
  pendingCaps.delete(msg.id);
  if (msg.ok) pending.resolve(msg.value);
  else pending.reject(normalizeError(msg.error));
}

// ── ipc shim (no real ipcMain exists in this process) ──────────────────
const handlers = new Map();
const listeners = new Map();

const ipcShim = {
  handle(channel, fn) {
    handlers.set(channel, fn);
    const id = nextId();
    pendingRegistrations.set(id, { kind: 'handle', channel });
    send({ t: 'ipc.register', id, kind: 'handle', channel });
  },
  on(channel, fn) {
    if (!listeners.has(channel)) listeners.set(channel, new Set());
    listeners.get(channel).add(fn);
    const id = nextId();
    pendingRegistrations.set(id, { kind: 'on', channel });
    send({ t: 'ipc.register', id, kind: 'on', channel });
  },
  removeHandler(channel) {
    handlers.delete(channel);
  },
  removeAllListeners(channel) {
    if (channel === undefined) {
      handlers.clear();
      listeners.clear();
    } else {
      listeners.delete(channel);
    }
  },
};

function onRegisterResult(msg) {
  const entry = pendingRegistrations.get(msg.id);
  if (entry) pendingRegistrations.delete(msg.id);
  if (msg.ok) return;
  if (!entry) return;
  if (entry.kind === 'handle') handlers.delete(entry.channel);
  else listeners.delete(entry.channel);
}

function onExpressRegisterResult(msg) {
  const entry = pendingRoutes.get(msg.id);
  if (!entry) return;
  pendingRoutes.delete(msg.id);
  if (msg.ok) return;
  const { method, path: routePath } = entry;
  const code = (msg.error && msg.error.code) || 'PLUGIN_ROUTE_REFUSED';
  const message = (msg.error && msg.error.message) || 'route refused by the main process';
  safeSend({
    t: 'log',
    level: 'warn',
    parts: [`[pluginRuntime] express route ${method} ${routePath} refused: ${code} (${message})`],
  });
}

function makeEvent(eventMeta) {
  const webContentsId = eventMeta && eventMeta.webContentsId;
  return {
    sender: {
      id: webContentsId,
      send(channel, payload) {
        send({ t: 'cap', id: nextId(), cap: 'webContents.send', args: [channel, payload] });
      },
    },
  };
}

async function handleIpcCall(msg) {
  const { id, kind, channel, data } = msg;
  try {
    const event = makeEvent(msg.event);
    let value;
    if (kind === 'invoke' || kind === 'handle') {
      const fn = handlers.get(channel);
      if (typeof fn !== 'function') {
        throw Object.assign(new Error(`No handler registered for '${channel}'`), {
          code: 'PLUGIN_HANDLER_MISSING',
        });
      }
      value = await fn(event, data);
    } else {
      const set = listeners.get(channel);
      if (!set || set.size === 0) {
        throw Object.assign(new Error(`No listener registered for '${channel}'`), {
          code: 'PLUGIN_HANDLER_MISSING',
        });
      }
      for (const fn of set) await fn(event, data);
    }
    send({ t: 'ipc.call.result', id, ok: true, value });
  } catch (error) {
    send({ t: 'ipc.call.result', id, ok: false, error });
  }
}

// ── electron shim (must be installed before requiring the plugin) ───────
let shimInstalled = false;
function installElectronShim() {
  if (shimInstalled) return;
  shimInstalled = true;

  const electronShim = {
    ipcMain: ipcShim,
    shell: {
      openPath(target) {
        return capRequest('shell.openPath', null, [target]);
      },
    },
  };

  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return electronShim;
    return originalLoad.apply(this, arguments);
  };

  const originalRequire = Module.prototype.require;
  Module.prototype.require = function (request) {
    if (request === 'electron') return electronShim;
    return originalRequire.apply(this, arguments);
  };
}

// ── restricted require (same rules as PluginManager._createRestrictedRequire) ─
const BUILTINS = new Set([
  'path', 'fs', 'fs/promises', 'os', 'crypto', 'events', 'stream',
  'url', 'util', 'zlib', 'buffer', 'string_decoder', 'timers', 'assert',
  'querystring',
]);

const PRIVILEGED = new Set([
  'child_process', 'net', 'http', 'https', 'tls', 'dns', 'dgram', 'worker_threads',
]);

function normalizeModuleName(name) {
  return (typeof name === 'string' && name.startsWith('node:'))
    ? name.slice('node:'.length)
    : name;
}

function createRestrictedRequire(init) {
  const base = Module.createRequire(path.join(init.projectRoot, 'noop.js'));
  const allowedDeps = new Set((init.manifest && init.manifest.dependencies) || []);

  return function restrictedRequire(moduleName) {
    const name = normalizeModuleName(moduleName);
    if (BUILTINS.has(name)) return base(moduleName);
    if (PRIVILEGED.has(name)) {
      if (allowedDeps.has(name)) return base(moduleName);
      throw new Error(
        `Module "${name}" is a privileged builtin — declare it in manifest.dependencies to use it`,
      );
    }
    if (allowedDeps.has(name) || allowedDeps.has(moduleName)) return base(moduleName);
    throw new Error(`Module "${moduleName}" is not allowed — add it to manifest dependencies`);
  };
}

// ── capability placeholders for phases b/c ─────────────────────────────
function capabilityUnavailable(name) {
  throw Object.assign(
    new Error(`Plugin capability "${name}" is not available in the process runtime yet (#306 D1-b/c)`),
    { code: CAPABILITY_NOT_IMPLEMENTED },
  );
}

function capabilityStub(name) {
  const message = `Plugin capability "${name}" is not available in the process runtime yet (#306 D1-b/c)`;
  const fail = () => {
    throw Object.assign(new Error(message), { code: CAPABILITY_NOT_IMPLEMENTED });
  };
  const target = function () { fail(); };
  return new Proxy(target, {
    get(_target, prop) {
      if (prop === 'then' || typeof prop === 'symbol') return undefined;
      return fail;
    },
    apply() { fail(); },
    construct() { fail(); },
  });
}

/**
 * #311: pinned host keys live in main (it owns the file). The child gets a thin
 * async proxy with the shape the connectors expect - `verify(host, port,
 * keyType, base64)`, `add({...})`, `list()`, `filePath()` - each call a
 * capability round-trip to the real `KnownHostsService`.
 *
 * Fail-closed: an unsupported method throws `CAPABILITY_NOT_IMPLEMENTED`
 * instead of returning undefined, so a typo in a connector cannot silently turn
 * "verify the key" into "trust anything".
 */
function createKnownHostsProxy() {
  // ssh2's hostVerifier is synchronous - it cannot await a capability. So the
  // child pulls the parsed entries once (and after every `add`) and then applies
  // the host's own comparison rules locally. Until the first fetch lands,
  // verify() answers UNKNOWN, which fails closed.
  const { compare } = require('../../services/knownHostsMatch');
  let entries = null;
  let inflight = null;
  const refresh = () => {
    if (inflight) return inflight;
    inflight = capRequest('knownHosts', 'entries', [])
      .then((list) => { entries = Array.isArray(list) ? list : []; return entries; })
      .catch(() => entries || [])
      .finally(() => { inflight = null; });
    return inflight;
  };
  refresh();

  return {
    verify(host, port, keyType, base64) {
      if (entries === null) { refresh(); return 'UNKNOWN'; }
      return compare(entries, host, port, keyType, base64);
    },
    async add(params) {
      const result = await capRequest('knownHosts', 'add', [params]);
      entries = null;
      refresh();
      return result;
    },
    /** Pull a fresh snapshot; awaitable, used right before a connect. */
    refresh: () => refresh(),
    list: () => capRequest('knownHosts', 'list', []),
    filePath: () => capRequest('knownHosts', 'filePath', []),
  };
}

/**
 * RDP certificate pin proxy. The pin file lives in main (the child cannot write
 * the config dir under --permission), so each call is a capability round-trip.
 * Only bundled plugins receive this key.
 */
function createRdpKnownHostsProxy() {
  return {
    getPin: (key) => capRequest('rdpKnownHosts', 'getPin', [key]),
    setPin: (key, fingerprint) => capRequest('rdpKnownHosts', 'setPin', [key, fingerprint]),
    clearPin: (key) => capRequest('rdpKnownHosts', 'clearPin', [key]),
    list: () => capRequest('rdpKnownHosts', 'list', []),
  };
}

/**
 * #339-B: real `proxyTunnel` for the process runtime. The plugin contract is
 * `(log) => ProxyService`-shaped (or a ready instance), and ssh/telnet call
 * `createProxyConnection(proxy, host, port, secretRepo)` expecting a socket
 * they can hand to ssh2 as `sock`. A socket cannot cross the boundary, so
 * main opens the tunnel through its ProxyService and listens on a one-shot
 * local forwarding endpoint; this side dials that endpoint and returns the
 * real socket, transparent to the plugin. The `secretRepo` argument is a
 * child-side function main cannot call - main resolves proxy credentials
 * from its own secret list instead. When the host has no ProxyService the
 * capability round-trip rejects with PLUGIN_CAPABILITY_NOT_IMPLEMENTED, a
 * clean coded error the caller turns into a tool result.
 */
function createProxyTunnelCapability() {
  const svc = {
    async createProxyConnection(proxy, targetHost, targetPort) {
      const tunnel = await capRequest('proxyTunnel', 'createProxyConnection', [proxy, targetHost, targetPort]);
      if (!tunnel || !tunnel.port) {
        throw Object.assign(
          new Error('proxyTunnel is not available in this host'),
          { code: CAPABILITY_NOT_IMPLEMENTED },
        );
      }
      return new Promise((resolve, reject) => {
        const sock = net.connect(tunnel.port, tunnel.host);
        const onError = (err) => {
          sock.removeListener('connect', onConnect);
          reject(err);
        };
        const onConnect = () => {
          sock.removeListener('error', onError);
          resolve(sock);
        };
        sock.once('error', onError);
        sock.once('connect', onConnect);
      });
    },
  };
  const factory = () => svc;
  factory.createProxyConnection = svc.createProxyConnection;
  return factory;
}

/**
 * #339-B: `proxyService` in the host context is the proxy-config repo
 * (`{proxies: [...]}`), which the ssh plugin reads synchronously to resolve
 * a profile's proxyId. A capability round-trip cannot answer synchronously,
 * so the stub is a plain object whose list is fetched at startup (awaited
 * before routes run) and refreshed in the background between opens. With no
 * repo in the host the list is simply empty and the open fails closed
 * upstream (no proxy found) rather than throwing capability errors.
 */
function createProxyServiceStub() {
  let proxies = [];
  let inflight = null;
  function refresh() {
    if (inflight) return inflight;
    inflight = capRequest('proxyService', 'proxies', [])
      .then((res) => {
        proxies = res && Array.isArray(res.proxies) ? res.proxies : [];
        return proxies;
      })
      .catch(() => proxies)
      .finally(() => { inflight = null; });
    return inflight;
  }
  const stub = {};
  Object.defineProperty(stub, 'proxies', {
    enumerable: true,
    get() {
      if (!inflight && proxies.length === 0) refresh();
      return proxies;
    },
    set(value) { proxies = Array.isArray(value) ? value : []; },
  });
  Object.defineProperty(stub, 'refresh', { enumerable: false, value: refresh });
  return stub;
}

async function fetchCapSafe(cap) {
  try {
    return await capRequest(cap);
  } catch (err) {
    safeSend({ t: 'log', level: 'warn', parts: [`[pluginRuntime] ${cap} failed: ${err.message}`] });
    return null;
  }
}

async function fetchSecrets() {
  try {
    const res = await capRequest('secrets.list');
    if (Array.isArray(res)) return res;
    if (res && Array.isArray(res.secrets)) return res.secrets;
    return [];
  } catch (err) {
    safeSend({ t: 'log', level: 'warn', parts: [`[pluginRuntime] secrets.list failed: ${err.message}`] });
    return [];
  }
}

function buildContext(init, { projectRequire, secrets, settings, platform, expressApp }) {
  const logger = {
    info: (...parts) => send({ t: 'log', level: 'info', parts }),
    warn: (...parts) => send({ t: 'log', level: 'warn', parts }),
    error: (...parts) => send({ t: 'log', level: 'error', parts }),
    debug: (...parts) => send({ t: 'log', level: 'debug', parts }),
  };

  const secretService = function secretService() {
    return {
      secrets,
      findSecretById(id) {
        return secrets.find((s) => s && s.id === id) || null;
      },
      findSecretByName(name) {
        return secrets.find((s) => s && s.name === name) || null;
      },
    };
  };

  const terminalMap = createTerminalMap({
    send: (msg) => send(msg),
    onWarn: (...parts) => logger.warn(...parts),
  });
  const sessionRegistry = createSessionRegistry({
    send: (msg) => send(msg),
    manifest: init.manifest || {},
  });
  const runtimeAPI = createRuntimeAPI({
    send: (msg) => send(msg),
    manifest: init.manifest || {},
    log: logger,
  });
  connectorHandle = createConnectorHost({
    send: (msg) => send(msg),
    log: logger,
    factories: runtimeAPI.connectors,
  });
  terminalHandle = terminalMap;
  sessionHandle = sessionRegistry;

  // Key order matches PluginManager._externalPluginContext(); no appRoot.
  return {
    logger,
    platform,
    terminalMap,
    sessionRegistry,
    proxyService: createProxyServiceStub(),
    proxyTunnel: createProxyTunnelCapability(),
    knownHostsService: createKnownHostsProxy(),
    ...(init.source === 'bundled' ? { rdpKnownHostsService: createRdpKnownHostsProxy() } : {}),
    expressApp,
    settings: () => settings,
    ipcMain: ipcShim,
    secretService,
    runtimeAPI,
    projectRequire,
  };
}

let initialized = false;

async function bootstrap(init) {
  // #306 D2: report whether the Node permission model is actually active
  // *before* any plugin code is required. Reading /etc/hostname is expected to
  // fail with ERR_ACCESS_DENIED; any other outcome means the child is running
  // with unrestricted file access and the host must say so loudly.
  let sandboxed = false;
  try {
    require('fs').readFileSync('/etc/hostname');
  } catch (err) {
    sandboxed = err.code === 'ERR_ACCESS_DENIED';
  }
  safeSend({
    t: 'sandbox.status',
    sandboxed,
    permission: typeof process.permission !== 'undefined',
  });

  installElectronShim();
  const projectRequire = createRestrictedRequire(init);
  const secrets = await fetchSecrets();
  const settings = await fetchCapSafe('settings.get');
  const platform = await fetchCapSafe('platform.get');

  const express = createExpressApp({
    send: (msg) => send(msg),
    onRoute: ({ method, path: routePath }) => {
      const id = nextId();
      pendingRoutes.set(id, { method, path: routePath });
      safeSend({ t: 'express.register', id, method, path: routePath });
    },
    capabilityUnavailable: (name) => capabilityUnavailable(name),
  });
  expressHandle = express.handleRequest;

  const ctx = buildContext(init, {
    projectRequire, secrets, settings, platform, expressApp: express.app,
  });
  // #339-B: populate the proxy-config list before routes run (open handlers
  // read it synchronously). A host without a proxy repo answers [] fast.
  if (ctx.proxyService && typeof ctx.proxyService.refresh === 'function') {
    await ctx.proxyService.refresh().catch(() => {});
  }

  const backendPath = path.resolve(init.pluginDir, init.manifest.backend || './backend/index.js');
  const backendModule = require(backendPath);
  const routes = typeof backendModule.createRoutes === 'function'
    ? backendModule.createRoutes
    : backendModule.register;
  if (typeof routes !== 'function') {
    throw Object.assign(
      new Error(`Plugin ${init.pluginId} exports neither createRoutes() nor register()`),
      { code: 'PLUGIN_ROUTES_MISSING' },
    );
  }
  await routes.call(backendModule, ctx);
  if (typeof express.installErrorHandler === 'function') express.installErrorHandler();
  send({ t: 'ready', pid: process.pid });
}

async function handleInit(msg) {
  if (initialized) return;
  initialized = true;
  if (initTimer) {
    clearTimeout(initTimer);
    initTimer = null;
  }
  try {
    await bootstrap(msg);
  } catch (err) {
    safeSend({ t: 'fatal', error: err });
    setTimeout(() => process.exit(1), 20);
  }
}

function dispatch(raw) {
  const msg = decode(raw);
  switch (msg.t) {
    case 'init': handleInit(msg); break;
    case 'ipc.call': handleIpcCall(msg); break;
    case 'shutdown': process.exit(0); break;
    case 'cap.result': onCapResult(msg); break;
    case 'ipc.register.result': onRegisterResult(msg); break;
    case 'express.register.result': onExpressRegisterResult(msg); break;
    case 'express.call':
    case 'express.body.chunk':
    case 'express.body.end':
      if (expressHandle) expressHandle(msg);
      break;
    case 'terminal.input':
      if (terminalHandle) terminalHandle.handleInput(msg);
      break;
    case 'terminal.resize':
      if (terminalHandle) terminalHandle.handleResize(msg);
      break;
    case 'terminal.close':
      if (terminalHandle) terminalHandle.handleClose(msg);
      break;
    case 'terminal.meta':
      if (terminalHandle) terminalHandle.handleMeta(msg);
      break;
    case 'session.call':
      if (sessionHandle) sessionHandle.handleCall(msg);
      break;
    case 'connector.create':
      if (connectorHandle) connectorHandle.handleCreate(msg);
      break;
    case 'connector.call':
      if (connectorHandle) connectorHandle.handleCall(msg);
      break;
    default: break;
  }
}

// ── fatal handlers: report, never swallow ──────────────────────────────
process.on('uncaughtException', (error) => {
  safeSend({ t: 'fatal', error });
  setTimeout(() => process.exit(1), 20);
});

process.on('unhandledRejection', (reason) => {
  const error = reason instanceof Error ? reason : new Error(String(reason));
  safeSend({ t: 'fatal', error });
  setTimeout(() => process.exit(1), 20);
});

// ── wait for init (10s), then dispatch ─────────────────────────────────
let initTimer = setTimeout(() => {
  safeSend({
    t: 'fatal',
    error: Object.assign(new Error('Plugin did not receive init within 10000ms'), {
      code: 'PLUGIN_RUNTIME_TIMEOUT',
    }),
  });
  setTimeout(() => process.exit(1), 20);
}, 10000);

if (process.parentPort && typeof process.parentPort.on === 'function') {
  process.parentPort.on('message', (event) => dispatch(event.data));
} else if (typeof process.on === 'function') {
  process.on('message', (raw) => dispatch(raw));
}
