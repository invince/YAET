/**
 * Session registry + runtime API shims for the plugin child (#306 D1-c).
 *
 * The plugin keeps the real session object (a PTY/exec stream) in this
 * process. Main only gets a proxy: session events are mirrored over the wire
 * and `write/connect/close/resize` come back as `session.call` messages.
 *
 * `runtimeAPI` is implemented locally: a connector factory is just a function
 * the plugin handed to itself, so it never needs to cross the boundary. The
 * approval manager does — approvals must be decided in the main process.
 */

const { serializeError } = require('./protocol');

const SESSION_EVENTS = ['output', 'disconnect', 'error', 'shellClose'];

function eventPayload(name, value) {
  const out = {};
  if (value instanceof Error) {
    out.error = value.message;
    if (value.code !== undefined) out.code = value.code;
    return out;
  }
  if (value && typeof value === 'object') {
    if (value.data !== undefined) out.data = value.data;
    if (value.error !== undefined) {
      out.error = value.error instanceof Error ? value.error.message : value.error;
    }
    if (value.code !== undefined) out.code = value.code;
    // #338: shellClose/disconnect consumers (sessionAttach) read the exit
    // status off the event - dropping these made every remote shell exit
    // look like exitCode null.
    if (value.exitCode !== undefined) out.exitCode = value.exitCode;
    if (value.signal !== undefined) out.signal = value.signal;
    if (value.hadError !== undefined) out.hadError = value.hadError;
    return out;
  }
  if (typeof value === 'string' && name === 'error') out.error = value;
  return out;
}

// Methods main may invoke on a plugin session. The plugin's session object can
// expose anything it likes; main must not be able to reach the rest of it
// through a typo or a future refactor.
const SESSION_METHODS = new Set([
  'write', 'connect', 'close', 'resize', 'isAlive', 'isConnected', 'getSystemMetrics',
]);

function createSessionRegistry({ send, manifest } = {}) {
  const local = new Map();
  const attached = new WeakSet();

  function attach(id, session) {
    if (!session || typeof session.on !== 'function') return;
    // Re-registering the same session (a reconnect) must not stack a second
    // set of listeners: every output chunk would be mirrored twice.
    if (attached.has(session)) return;
    attached.add(session);
    for (const name of SESSION_EVENTS) {
      session.on(name, (value) => {
        send({ t: 'session.event', id, name, payload: eventPayload(name, value) });
      });
    }
  }

  const registry = {
    register(id, type, owner, session) {
      const entry = { id, type, owner, session };
      local.set(id, entry);
      attach(id, session);
      send({ t: 'session.register', id, type, owner, events: SESSION_EVENTS.slice() });
      return entry;
    },

    unregister(id) {
      local.delete(id);
      send({ t: 'session.unregister', id });
    },

    get(id) {
      return local.get(id);
    },

    has(id) {
      return local.has(id);
    },

    keys() {
      return local.keys();
    },

    values() {
      return local.values();
    },

    entries() {
      return local.entries();
    },

    forEach(callback, thisArg) {
      local.forEach((value, key) => callback.call(thisArg, value, key, registry));
    },

    get size() {
      return local.size;
    },

    delete(id) {
      registry.unregister(id);
    },

    async handleCall({ id, callId, method, args } = {}) {
      const entry = local.get(id);
      if (!entry || !entry.session) {
        send({
          t: 'session.call.result',
          id,
          callId,
          ok: false,
          error: { code: 'SESSION_NOT_FOUND', message: `No session registered for '${id}'` },
        });
        return;
      }
      if (!SESSION_METHODS.has(method)) {
        send({
          t: 'session.call.result',
          id,
          callId,
          ok: false,
          error: { code: 'SESSION_METHOD_NOT_ALLOWED', message: `Method '${method}' is not proxyable` },
        });
        return;
      }
      const fn = entry.session[method];
      if (typeof fn !== 'function') {
        send({
          t: 'session.call.result',
          id,
          callId,
          ok: false,
          error: { code: 'SESSION_METHOD_MISSING', message: `Session has no method '${method}'` },
        });
        return;
      }
      try {
        const value = await fn.apply(entry.session, Array.isArray(args) ? args : []);
        send({ t: 'session.call.result', id, callId, ok: true, value });
      } catch (err) {
        send({
          t: 'session.call.result',
          id,
          callId,
          ok: false,
          // #337: keep the thrown code/details instead of flattening every
          // failure into SESSION_CALL_FAILED with only a message.
          error: serializeError(err, 'SESSION_CALL_FAILED'),
        });
      }
    },
  };

  return registry;
}

function createRuntimeAPI({ send, manifest, log } = {}) {
  const declaredType = manifest && manifest.profileType;
  const connectors = new Map();
  const configResolvers = new Map();

  const warn = (...parts) => {
    if (log && typeof log.warn === 'function') return log.warn(...parts);
    try {
      send({ t: 'log', level: 'warn', parts });
    } catch (_) {
      /* no IPC left */
    }
    return undefined;
  };

  const api = {
    registerConnector(type, factory) {
      if (type !== declaredType) {
        warn(
          `[pluginRuntime] plugin blocked from registering connector for type "${type}" `
          + `(declared: ${declaredType})`,
        );
        return;
      }
      connectors.set(type, factory);
      // Main needs a proxy factory in the shared connector registry, otherwise
      // the built-in AI / session tools lose this connector entirely.
      send({ t: 'connector.register', type });
    },

    createConnector(type, logger, config = {}) {
      const factory = connectors.get(type);
      if (typeof factory !== 'function') {
        throw Object.assign(
          new Error(`No connector registered for ${type}`),
          { code: 'CONNECTOR_NOT_REGISTERED' },
        );
      }
      return factory(logger, config);
    },

    registerConfigResolver(type, resolver) {
      configResolvers.set(type, resolver);
    },

    getApprovalManager() {
      throw Object.assign(
        new Error('Approvals must be handled in the main process (#306 D1-c)'),
        { code: 'PLUGIN_CAPABILITY_NOT_IMPLEMENTED' },
      );
    },
  };

  // The connector host needs the same table this API writes into.
  Object.defineProperty(api, 'connectors', { value: connectors, enumerable: false });
  return api;
}

/**
 * Serves `connector.create` / `connector.call` from main (#306 D1-d).
 *
 * `create` runs the plugin's registered factory here, in the child, and returns
 * an opaque handle; `call` invokes one method on that session. Main only ever
 * sees the handle, never the session object.
 */
function createConnectorHost({ send, log, factories } = {}) {
  const sessions = new Map(); // handleId -> session
  const table = factories instanceof Map ? factories : new Map();
  let nextHandle = 0;

  const fail = (callId, code, message, err) => send({
    t: 'connector.call.result',
    callId,
    ok: false,
    // #337: a factory that throws a coded error keeps its code/details.
    error: err ? serializeError(err, code) : { code, message },
  });

  // #338: a connector session is an EventEmitter in this process (PTY output,
  // shellClose, ...). Mirror its events to main as `connector.event` so the
  // main-side proxy can re-emit them - without this, `session_attach` has no
  // output stream to read and the session looks permanently silent.
  function attachEvents(handleId, session) {
    if (!session || typeof session.on !== 'function') return;
    for (const name of SESSION_EVENTS) {
      session.on(name, (value) => {
        send({ t: 'connector.event', handleId, name, payload: eventPayload(name, value) });
      });
    }
  }

  return {
    handleCreate(msg = {}) {
      const { callId, type } = msg;
      const factory = table.get(type);
      if (typeof factory !== 'function') {
        fail(callId, 'CONNECTOR_NOT_REGISTERED', `No connector registered for ${type}`);
        return;
      }
      try {
        const session = factory(log, msg.config);
        const handleId = String(nextHandle++);
        sessions.set(handleId, session);
        attachEvents(handleId, session);
        send({ t: 'connector.created', callId, handleId });
      } catch (err) {
        fail(callId, 'CONNECTOR_CREATE_FAILED', (err && err.message) || String(err), err);
      }
    },

    async handleCall(msg = {}) {
      const { callId, handleId, method, args } = msg;
      const session = sessions.get(handleId);
      if (!session) {
        fail(callId, 'CONNECTOR_HANDLE_MISSING', `No connector session for handle ${handleId}`);
        return;
      }
      const fn = session[method];
      if (typeof fn !== 'function') {
        fail(callId, 'CONNECTOR_METHOD_MISSING', `Connector has no method '${method}'`);
        return;
      }
      try {
        const value = await fn.apply(session, Array.isArray(args) ? args : []);
        send({ t: 'connector.call.result', callId, ok: true, value });
      } catch (err) {
        send({
          t: 'connector.call.result',
          callId,
          ok: false,
          // #337: code/message alone dropped `err.details` for every
          // connector failure (host-key errors above all).
          error: serializeError(err, 'CONNECTOR_CALL_FAILED'),
        });
      }
    },
  };
}

module.exports = { createSessionRegistry, createRuntimeAPI, createConnectorHost };
