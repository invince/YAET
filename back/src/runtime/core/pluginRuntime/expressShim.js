/**
 * Express shim for the plugin child (#306 D1-b).
 *
 * The plugin gets a real `express()` app, but only through a wrapper that
 * forwards route registration to the main process. The main process owns the
 * actual HTTP listener and decides whether a route may exist; requests arrive
 * here as `express.call` messages and are replayed into the local app.
 *
 * The wrapper never exposes the internal app object, `_router`, `listen`, or
 * `set`. Anything outside the six registration verbs throws
 * `PLUGIN_CAPABILITY_NOT_IMPLEMENTED` instead of silently doing nothing.
 */

const { Readable, Writable } = require('stream');

const CAPABILITY_NOT_IMPLEMENTED = 'PLUGIN_CAPABILITY_NOT_IMPLEMENTED';
const ROUTE_METHODS = ['post', 'get', 'put', 'patch', 'delete', 'all'];

class RemoteRequest extends Readable {
  constructor({ method, url, headers, params, bodyMode, body, remoteAddress }) {
    super();
    this.method = String(method || 'GET').toUpperCase();
    // Middleware that keys off the client connection (express-rate-limit reads
    // `req.ip`, which resolves through `req.socket.remoteAddress`) crashes without
    // this - the request object is replayed, not read off a socket. The real
    // address comes from the inbound request in main.
    const address = remoteAddress || '127.0.0.1';
    this.ip = address;
    this.ips = [];
    this.socket = { remoteAddress: address };
    this.connection = this.socket;
    this.secure = false;
    this.url = url || '/';
    this.originalUrl = this.url;
    const question = this.url.indexOf('?');
    this.path = question === -1 ? this.url : this.url.slice(0, question);
    this.headers = headers || {};
    this.params = params || {};
    // Express parses `req.query` lazily off the url; the prototype swap in its
    // init middleware would replace it, so keep a plain own property.
    const search = question === -1 ? '' : this.url.slice(question + 1);
    this.query = Object.fromEntries(new URLSearchParams(search));
    this.body = bodyMode === 'stream' ? undefined : body;

    // Express replaces the prototype with its own request object, so anything
    // the stream machinery needs must live on the instance, not the prototype.
    this._read = () => {};
    // `setPrototypeOf(req, app.request)` puts IncomingMessage in the chain, and
    // its `_destroy` emits 'aborted' unless `complete` is set. Multer reads that
    // as a client abort, so keep the instance's own no-op destroy.
    this.complete = true;
    this.aborted = false;
    this._destroy = (err, callback) => callback(err);

    if (bodyMode !== 'stream') this.push(null);
  }
}

class RemoteResponse extends Writable {
  constructor({ id, send }) {
    super();
    this._id = id;
    this._send = send;
    this._status = 200;
    this.statusCode = 200;
    this._headers = {};
    this._headSent = false;
    this._ended = false;

    // Express does `setPrototypeOf(res, app.response)` inside its init
    // middleware. Own properties shadow that prototype, so these survive.
    this.status = (code) => {
      this._status = code;
      this.statusCode = code;
      return this;
    };
    this.setHeader = (name, value) => {
      this._headers[name] = value;
      return this;
    };
    this.header = (name, value) => {
      if (value === undefined) return this._headers[name];
      return this.setHeader(name, value);
    };
    this.getHeader = (name) => {
      if (this._headers[name] !== undefined) return this._headers[name];
      const lower = String(name).toLowerCase();
      for (const key of Object.keys(this._headers)) {
        if (key.toLowerCase() === lower) return this._headers[key];
      }
      return undefined;
    };
    this.removeHeader = (name) => {
      delete this._headers[name];
      const lower = String(name).toLowerCase();
      for (const key of Object.keys(this._headers)) {
        if (key.toLowerCase() === lower) delete this._headers[key];
      }
    };
    this.set = (name, value) => {
      if (name && typeof name === 'object') {
        for (const key of Object.keys(name)) this._headers[key] = name[key];
        return this;
      }
      return this.setHeader(name, value);
    };
    this.append = (name, value) => {
      const current = this.getHeader(name);
      if (current === undefined) return this.setHeader(name, value);
      return this.setHeader(name, [].concat(current, value).join(', '));
    };
    this.type = (value) => {
      const text = String(value);
      const type = text.includes('/') ? text : (text === 'json' ? 'application/json' : text);
      return this.setHeader('Content-Type', type);
    };
    this.json = (value) => {
      this.setHeader('Content-Type', 'application/json; charset=utf-8');
      this.end(JSON.stringify(value));
      return this;
    };
    this.send = (value) => {
      if (value === undefined || value === null) {
        this.end();
        return this;
      }
      if (Buffer.isBuffer(value) || typeof value === 'string') {
        this.end(value);
        return this;
      }
      return this.json(value);
    };
    this.write = (chunk, encoding, callback) => {
      this._writeChunk(chunk);
      const done = typeof encoding === 'function' ? encoding : callback;
      if (typeof done === 'function') done();
      return true;
    };
    this.end = (chunk, encoding, callback) => {
      if (chunk !== undefined && chunk !== null && typeof chunk !== 'function') {
        this._writeChunk(chunk);
      }
      this._finish();
      const done = typeof chunk === 'function'
        ? chunk
        : (typeof encoding === 'function' ? encoding : callback);
      if (typeof done === 'function') done();
      return this;
    };

    this._write = (chunk, encoding, callback) => {
      this._writeChunk(chunk);
      callback();
    };
    this._final = (callback) => {
      this._finish();
      callback();
    };

    // Express response helpers that need a real socket. The prototype swap in
    // express's init middleware would otherwise hand the plugin a version that
    // tries to write to a socket that does not exist (silent hang or a
    // confusing stack). Fail loudly instead.
    const notImplemented = (name) => () => {
      throw Object.assign(
        new Error(`res.${name} is not available in the plugin process runtime (#306 D1-b)`),
        { code: CAPABILITY_NOT_IMPLEMENTED },
      );
    };
    for (const name of ['sendFile', 'download', 'redirect', 'render', 'cookie', 'clearCookie', 'format', 'location']) {
      this[name] = notImplemented(name);
    }

    // Express does `setPrototypeOf(res, app.response)` in its init middleware,
    // which drops these class methods. Bind them onto the instance so the
    // internal helpers keep resolving after the prototype is replaced.
    this._flushHead = RemoteResponse.prototype._flushHead.bind(this);
    this._writeChunk = RemoteResponse.prototype._writeChunk.bind(this);
    this._finish = RemoteResponse.prototype._finish.bind(this);
  }

  _flushHead() {
    if (this._headSent) return;
    this._headSent = true;
    const status = typeof this.statusCode === 'number' ? this.statusCode : this._status;
    this._send({
      t: 'express.result',
      id: this._id,
      ok: true,
      head: { status, headers: this._headers },
    });
  }

  _writeChunk(chunk) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this._flushHead();
    this._send({ t: 'express.chunk', id: this._id, data });
  }

  _finish() {
    if (this._ended) return;
    this._ended = true;
    this._flushHead();
    this._send({ t: 'express.chunkEnd', id: this._id });
    process.nextTick(() => {
      try {
        this.emit('finish');
        this.emit('close');
      } catch (_) { /* nobody is listening in the child */ }
    });
  }
}

function createExpressApp({ send, onRoute, capabilityUnavailable }) {
  const express = require('express');
  const realApp = express();
  const pendingRequests = new Map(); // id -> RemoteRequest (streaming bodies)

  const unavailable = typeof capabilityUnavailable === 'function'
    ? capabilityUnavailable
    : (name) => {
      throw Object.assign(
        new Error(`Plugin capability "expressApp.${name}" is not available`),
        { code: CAPABILITY_NOT_IMPLEMENTED },
      );
    };

  const wrapper = {};
  for (const method of ROUTE_METHODS) {
    wrapper[method] = (path, ...handlers) => {
      realApp[method](path, ...handlers);
      onRoute({ method, path });
      return exposed;
    };
  }
  // `use` stays inside the child: it only stacks middleware on this plugin's
  // own app, which is where forwarded requests are replayed. Reporting it to
  // main would be a lie (main mounts one forwarder per route, not middleware)
  // and used to earn a spurious PLUGIN_ROUTE_METHOD_INVALID warning.
  wrapper.use = (path, ...handlers) => {
    realApp.use(path, ...handlers);
    return exposed;
  };

  const exposed = new Proxy(wrapper, {
    get(target, prop) {
      if (prop === 'then') return undefined;
      if (typeof prop === 'symbol') return target[prop];
      if (Object.prototype.hasOwnProperty.call(target, prop)) return target[prop];
      return unavailable(`expressApp.${String(prop)}`);
    },
  });

  function handleRequest(msg) {
    if (!msg || typeof msg !== 'object') return;

    if (msg.t === 'express.body.chunk') {
      const req = pendingRequests.get(msg.id);
      if (req && !req.readableEnded) req.push(msg.data);
      return;
    }
    if (msg.t === 'express.body.end') {
      const req = pendingRequests.get(msg.id);
      pendingRequests.delete(msg.id);
      if (req && !req.readableEnded) req.push(null);
      return;
    }

    const { id, method, url, headers, params, bodyMode, body, remoteAddress } = msg;
    const req = new RemoteRequest({ method, url, headers, params, bodyMode, body, remoteAddress });
    if (bodyMode === 'stream') pendingRequests.set(id, req);

    const res = new RemoteResponse({ id, send });
    try {
      realApp.handle(req, res);
    } catch (error) {
      if (!res._headSent) send({ t: 'express.failed', id, error });
    }
  }

  // Registered after the plugin's own routes (a router never revisits layers
  // it already passed, so this must come last). Without it a throw inside a
  // route falls through to express's finalhandler, which answers `text/html`
  // and loses the error code.
  function installErrorHandler() {
    realApp.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
      if (res.headersSent) return;
      res.status(500).json({
        error: {
          code: (err && err.code) || 'PLUGIN_ROUTE_FAILED',
          message: (err && err.message) || 'Plugin route failed',
        },
      });
    });
  }

  return { app: exposed, handleRequest, installErrorHandler };
}

module.exports = { createExpressApp };
