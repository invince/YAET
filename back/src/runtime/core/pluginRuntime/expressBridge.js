/**
 * Express route bridge for the plugin runtime (#306 D1-b).
 *
 * The plugin child registers `(method, path)` pairs; this class decides whether
 * each one may exist (inside `/api/`, valid verb, not already taken) and mounts
 * a forwarder on the main-process express app. Inbound requests are serialized
 * to the child (multipart bodies as a byte stream) and the child's response is
 * written back chunk by chunk.
 *
 * Credentials never cross: only `content-type`, `content-length`, `accept` and
 * `user-agent` are forwarded, never `cookie`, `authorization` or `x-api-token`.
 */

const ROUTE_METHODS = new Set(['post', 'get', 'put', 'patch', 'delete', 'all']);
const FORWARDED_HEADERS = new Set(['content-type', 'content-length', 'accept', 'user-agent']);
const MANAGED = Symbol.for('yaet.pluginExpress.managed');
const REGISTRY = Symbol.for('yaet.pluginExpress.routes');
const DEFAULT_MAX_BODY_BYTES = 128 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120000;

function routeKey(method, path) {
  return `${method} ${path}`;
}

function getRegistry(app) {
  if (!app || (typeof app !== 'object' && typeof app !== 'function')) return null;
  if (!app[REGISTRY]) {
    try {
      Object.defineProperty(app, REGISTRY, {
        value: new Map(),
        enumerable: false,
        configurable: false,
      });
    } catch (_) {
      app[REGISTRY] = new Map();
    }
  }
  return app[REGISTRY];
}

function hasForeignRoute(app, method, path) {
  const stack = app && app._router && Array.isArray(app._router.stack)
    ? app._router.stack
    : [];
  for (const layer of stack) {
    if (!layer || !layer.route) continue;
    const route = layer.route;
    if (route.path !== path) continue;
    const methods = route.methods || {};
    const matches = method === 'all'
      ? true
      : (methods[method] === true || methods._all === true);
    if (!matches) continue;
    const handlers = Array.isArray(route.stack) ? route.stack : [];
    const foreign = handlers.some((handler) => (
      !(handler && handler.handle && handler.handle[MANAGED])
    ));
    if (foreign) return true;
  }
  return false;
}

function pickHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== 'object') return out;
  for (const name of Object.keys(headers)) {
    const lower = name.toLowerCase();
    if (FORWARDED_HEADERS.has(lower)) out[lower] = headers[name];
  }
  return out;
}

function pickParams(params) {
  const out = {};
  if (!params || typeof params !== 'object') return out;
  for (const name of Object.keys(params)) {
    if (typeof params[name] === 'string') out[name] = params[name];
  }
  return out;
}

function respondJson(res, status, payload) {
  if (!res) return;
  if (res.headersSent) {
    try { res.end(); } catch (_) { /* connection already gone */ }
    return;
  }
  try {
    res.status(status).json(payload);
  } catch (_) {
    try {
      res.status(status).end(JSON.stringify(payload));
    } catch (_) { /* connection already gone */ }
  }
}

class ExpressBridge {
  constructor({
    expressApp,
    log,
    pluginId,
    sendToChild,
    maxBodyBytes,
    timeoutMs,
  } = {}) {
    this.expressApp = expressApp;
    this.log = log || { info() {}, warn() {}, error() {}, debug() {} };
    this.pluginId = pluginId || 'unknown';
    this.sendToChild = typeof sendToChild === 'function' ? sendToChild : () => {};
    this.maxBodyBytes = Number.isFinite(maxBodyBytes) ? maxBodyBytes : DEFAULT_MAX_BODY_BYTES;
    this.timeoutMs = Number.isFinite(timeoutMs) ? timeoutMs : DEFAULT_TIMEOUT_MS;

    this._registry = getRegistry(this.expressApp);
    this._pending = new Map(); // request id -> { res, headSent, timer }
    this._nextId = 0;
    this._routes = new Set();
    this._disposed = false;
  }

  registerRoute({ method, path, reply }) {
    const answer = typeof reply === 'function' ? reply : () => {};
    const refuse = (code, message) => answer(false, { code, message });

    if (this._disposed) {
      return refuse('PLUGIN_RUNTIME_GONE', 'Plugin runtime is no longer available');
    }
    if (typeof path !== 'string' || !path.startsWith('/api/')) {
      return refuse(
        'PLUGIN_ROUTE_OUTSIDE_API',
        `Route '${String(path)}' must be under /api/ (behind the token gate)`,
      );
    }
    if (!ROUTE_METHODS.has(method)) {
      return refuse(
        'PLUGIN_ROUTE_METHOD_INVALID',
        `Route method '${String(method)}' is not one of ${[...ROUTE_METHODS].join(', ')}`,
      );
    }
    const app = this.expressApp;
    if (!app || typeof app[method] !== 'function') {
      return refuse('PLUGIN_EXPRESS_UNAVAILABLE', 'No express app available in this host');
    }
    const registry = this._registry;
    if (!registry) {
      return refuse('PLUGIN_EXPRESS_UNAVAILABLE', 'No express app available in this host');
    }

    const key = routeKey(method, path);
    const existing = registry.get(key);
    if (existing) {
      if (existing.bridge === this) {
        return refuse('PLUGIN_ROUTE_TAKEN', `Route ${method} ${path} is already registered`);
      }
      // A reload stops the old child, disposes its bridge, then starts a new
      // one for the same plugin. Re-registering the same path may reuse the
      // old (still mounted) forwarder, but only for the same plugin and only
      // once the old bridge is gone.
      if (existing.pluginId === this.pluginId && existing.bridge && existing.bridge._disposed) {
        existing.bridge = this;
        existing.dispatcher[MANAGED] = true;
        this._routes.add(key);
        return answer(true);
      }
      return refuse(
        'PLUGIN_ROUTE_TAKEN',
        `Route ${method} ${path} is already registered by ${existing.pluginId}`,
      );
    }
    if (hasForeignRoute(app, method, path)) {
      return refuse('PLUGIN_ROUTE_TAKEN', `Route ${method} ${path} is already registered`);
    }

    const entry = { pluginId: this.pluginId, bridge: this };
    const dispatcher = (req, res) => {
      const current = registry.get(key);
      if (!current || !current.bridge || current.bridge._disposed) {
        respondJson(res, 503, { error: { code: 'PLUGIN_RUNTIME_GONE' } });
        return;
      }
      current.bridge._forward(req, res);
    };
    dispatcher[MANAGED] = true;
    entry.dispatcher = dispatcher;

    try {
      app[method](path, dispatcher);
    } catch (err) {
      return refuse('PLUGIN_ROUTE_REGISTER_FAILED', err.message);
    }
    registry.set(key, entry);
    this._routes.add(key);
    return answer(true);
  }

  handleResponse(msg) {
    const pending = this._pending.get(msg.id);
    if (!pending) return;

    switch (msg.t) {
      case 'express.result': {
        if (msg.ok === false) {
          this._finishFailed(msg.id, pending, msg.error || {});
          return;
        }
        const head = msg.head || {};
        try {
          if (head.status !== undefined) pending.res.status(head.status);
          const headers = head.headers || {};
          for (const name of Object.keys(headers)) {
            if (headers[name] !== undefined) pending.res.setHeader(name, headers[name]);
          }
        } catch (err) {
          this._failPending(msg.id, 500, 'PLUGIN_RESPONSE_INVALID', err.message);
          return;
        }
        pending.headSent = true;
        if (pending.timer) {
          clearTimeout(pending.timer);
          pending.timer = null;
        }
        return;
      }

      case 'express.chunk': {
        try {
          pending.res.write(Buffer.isBuffer(msg.data) ? msg.data : Buffer.from(msg.data || ''));
        } catch (err) {
          this._failPending(msg.id, 500, 'PLUGIN_RESPONSE_WRITE_FAILED', err.message);
        }
        return;
      }

      case 'express.chunkEnd': {
        this._pending.delete(msg.id);
        if (pending.timer) clearTimeout(pending.timer);
        try { pending.res.end(); } catch (_) { /* client gone */ }
        return;
      }

      case 'express.failed': {
        this._finishFailed(msg.id, pending, msg.error || {});
        return;
      }

      default:
        return;
    }
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;

    if (this._registry) {
      for (const key of this._routes) {
        const entry = this._registry.get(key);
        if (entry && entry.bridge === this) this._registry.delete(key);
      }
    }
    this._routes.clear();

    for (const [, pending] of this._pending) {
      if (pending.timer) clearTimeout(pending.timer);
      if (!pending.headSent) {
        respondJson(pending.res, 503, { error: { code: 'PLUGIN_RUNTIME_GONE' } });
      } else {
        try { pending.res.end(); } catch (_) { /* client gone */ }
      }
    }
    this._pending.clear();
  }

  // ── internals ────────────────────────────────────────────────────────
  _forward(req, res) {
    if (this._disposed) {
      respondJson(res, 503, { error: { code: 'PLUGIN_RUNTIME_GONE' } });
      return;
    }

    const id = String(this._nextId++);
    const method = String(req.method || 'GET').toLowerCase();
    const url = req.originalUrl || req.url || '/';
    const headers = pickHeaders(req.headers);
    const params = pickParams(req.params);
    const contentType = String((req.headers && req.headers['content-type']) || '').toLowerCase();
    const bodyMode = contentType.startsWith('multipart/') ? 'stream' : 'buffer';

    const pending = { res, headSent: false, timer: null };
    this._pending.set(id, pending);
    pending.timer = setTimeout(() => {
      this._failPending(id, 504, 'PLUGIN_REQUEST_TIMEOUT', 'Plugin did not respond in time');
    }, this.timeoutMs);
    if (typeof pending.timer.unref === 'function') pending.timer.unref();

    try {
      this.sendToChild({
        t: 'express.call',
        id,
        method,
        url,
        headers,
        params,
        bodyMode,
        body: bodyMode === 'buffer' ? (req.body !== undefined ? req.body : {}) : undefined,
        remoteAddress: (req.socket && req.socket.remoteAddress) || req.ip || undefined,
      });
    } catch (err) {
      this._failPending(id, 500, 'PLUGIN_RUNTIME_SEND_FAILED', err.message);
      return;
    }

    if (bodyMode === 'stream') this._pumpBody(id, req);
  }

  _pumpBody(id, req) {
    let total = 0;
    let done = false;

    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
    };

    const onData = (chunk) => {
      if (done) return;
      total += chunk.length;
      if (total > this.maxBodyBytes) {
        done = true;
        cleanup();
        this._failPending(
          id, 413, 'PLUGIN_REQUEST_TOO_LARGE',
          `Request body exceeds ${this.maxBodyBytes} bytes`,
        );
        try { this.sendToChild({ t: 'express.body.end', id }); } catch (_) { /* gone */ }
        if (typeof req.resume === 'function') req.resume();
        return;
      }
      try {
        this.sendToChild({ t: 'express.body.chunk', id, data: chunk });
      } catch (err) {
        done = true;
        cleanup();
        this._failPending(id, 500, 'PLUGIN_RUNTIME_SEND_FAILED', err.message);
        if (typeof req.resume === 'function') req.resume();
      }
    };

    const onEnd = () => {
      if (done) return;
      done = true;
      cleanup();
      try {
        this.sendToChild({ t: 'express.body.end', id });
      } catch (err) {
        this._failPending(id, 500, 'PLUGIN_RUNTIME_SEND_FAILED', err.message);
      }
    };

    const onError = (err) => {
      if (done) return;
      done = true;
      cleanup();
      this._failPending(id, 400, 'PLUGIN_REQUEST_BODY_ERROR', err.message);
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  }

  _finishFailed(id, pending, error) {
    this._pending.delete(id);
    if (pending.timer) clearTimeout(pending.timer);
    if (!pending.headSent) {
      respondJson(pending.res, 500, {
        error: {
          code: (error && error.code) || 'PLUGIN_ROUTE_FAILED',
          message: (error && error.message) || 'Plugin route failed',
        },
      });
    } else {
      try { pending.res.end(); } catch (_) { /* client gone */ }
    }
  }

  _failPending(id, status, code, message) {
    const pending = this._pending.get(id);
    if (!pending) return;
    this._pending.delete(id);
    if (pending.timer) clearTimeout(pending.timer);
    if (!pending.headSent) {
      const sufficient = status >= 500 && code !== 'PLUGIN_REQUEST_TIMEOUT';
      const error = sufficient && message ? { code, message } : { code };
      respondJson(pending.res, status, { error });
    } else {
      try { pending.res.end(); } catch (_) { /* client gone */ }
    }
  }
}

module.exports = { ExpressBridge };
