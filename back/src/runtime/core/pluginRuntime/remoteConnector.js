/**
 * Main-process proxy for a connector session that lives in a plugin child (#306 D1-d).
 *
 * `runtime/connectors/registry.createConnector(type)` is synchronous and hands
 * the caller an object whose methods it awaits, so this proxy is handed out
 * immediately and builds the real session in the child on first use. Every
 * method call becomes a `connector.call` RPC; nothing else crosses.
 *
 * After the child dies every call rejects with PLUGIN_RUNTIME_GONE instead of
 * hanging: the registry has no unregister, so the factory stays visible.
 *
 * #338: the proxy is also an EventEmitter view. Terminal sessions emit
 * `output`/`shellClose`/`disconnect`/`error` inside the child; the connector
 * host mirrors them as `connector.event` and ConnectorBridge re-emits them on
 * the local emitter registered for the handle. `session_attach` subscribes
 * through `.on(...)` exactly like it does for an in-process session, so the
 * contract no longer depends on which side of the process boundary the
 * session object lives on. The emitter methods are served locally and are
 * never RPC'd to the child (an RPC `removeAllListeners` used to round-trip
 * the whole session object back through the encoder).
 */

const { EventEmitter } = require('events');

const RUNTIME_GONE = 'PLUGIN_RUNTIME_GONE';

function goneError() {
  return Object.assign(
    new Error('The plugin process that owns this connector is gone'),
    { code: RUNTIME_GONE },
  );
}

const EMITTER_METHODS = new Set([
  'on', 'once', 'off', 'addListener', 'removeListener', 'removeAllListeners',
  'prependListener', 'prependOnceListener', 'emit',
  'listenerCount', 'listeners', 'rawListeners', 'eventNames',
  'setMaxListeners', 'getMaxListeners',
]);

/**
 * @param {object} deps
 * @param {string} deps.type profile type (e.g. 'S3_FILE_EXPLORER')
 * @param {object} [deps.config]
 * @param {{create:Function, call:Function, alive:Function, registerEmitter?:Function}} deps.host
 * @returns {Proxy} session-like object: every method is an RPC, events are local
 */
function createRemoteConnector({ type, config, host }) {
  const emitter = new EventEmitter();
  const target = { _type: type, _config: config, _handle: null, _creating: null, _emitter: emitter };

  function ensure() {
    if (!host.alive()) return Promise.reject(goneError());
    if (target._handle) return Promise.resolve(target._handle);
    if (!target._creating) {
      target._creating = host.create(type, config)
        .then((handleId) => {
          target._handle = handleId;
          if (typeof host.registerEmitter === 'function') host.registerEmitter(handleId, emitter);
          return handleId;
        })
        .catch((err) => {
          target._creating = null;
          throw err;
        });
    }
    return target._creating;
  }

  // Synchronous local status for registry/attach consumers. A disconnected
  // child or an explicitly closed connector cannot be reported as running.
  let closed = false;
  return new Proxy(target, {
    get(obj, prop) {
      // Never a thenable: `await connector` must not try to resolve it.
      if (prop === 'then' || typeof prop === 'symbol') return undefined;
      if (prop === '_type' || prop === '_config' || prop === '_handle' || prop === '_emitter') return obj[prop];
      if (prop === '__remoteConnector') return true;
      if (EMITTER_METHODS.has(prop)) {
        return (...args) => emitter[prop](...args);
      }
      // `sessionAttach` reads `session.stream && session.stream.destroyed`;
      // keep the property present and null so liveness is decided by isAlive().
      if (prop === 'stream') return null;
      if (prop === 'isAlive') return () => host.alive() && !closed;
      return async (...args) => {
        if (!host.alive()) throw goneError();
        const handleId = await ensure();
        const result = await host.call(handleId, String(prop), args);
        if (prop === 'close' || prop === 'disconnect') closed = true;
        if (prop === 'connect') closed = result === false;
        return result;
      };
    },
    set() {
      return false;
    },
  });
}

module.exports = { createRemoteConnector, RUNTIME_GONE };
