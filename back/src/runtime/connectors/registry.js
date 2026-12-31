/**
 * Connector registry — the one place where a profile type is bound to a
 * connector factory.
 *
 * Plugins own the implementation; the host (or the headless bootstrap) calls
 * `registerConnector(type, factory)` once at startup, and every consumer
 * (session tools, ACP/MCP adapters, CLI commands) asks for a session through
 * `createConnector()` instead of `require`-ing a plugin directly.
 *
 * This module is deliberately dependency-free: no electron, no plugin paths,
 * no adapter imports. See AGENTS.md 2027 layering rules — `runtime/**` must not
 * know plugins exist.
 */

const factories = new Map();
const desktopFactories = new Map();
// #317: a type whose plugin backend has not been forked yet. `factories` holds
// a proxy factory so synchronous `createConnector()` keeps working; the entry
// here remembers the starter and the proxy, so the real registration can take
// the slot over once the child is up.
const lazyFactories = new Map(); // type -> { starter, factory, kind }

/** @param {string} type profile type, e.g. 'SSH_TERMINAL' */
/** @param {(log: object, config: object) => object} factory */
function registerConnector(type, factory) {
  if (typeof type !== 'string' || !type) throw new Error('registerConnector: type is required');
  if (typeof factory !== 'function') throw new Error(`registerConnector: factory for ${type} must be a function`);
  factories.set(type, factory);
}

function hasConnector(type) {
  return factories.has(type);
}

/**
 * Build a connector (a live session object) for `type`.
 * @param {string} type
 * @param {object} log
 * @param {object} [config]
 */
function createConnector(type, log, config) {
  const factory = factories.get(type);
  if (!factory) {
    throw new Error(
      `No connector registered for ${type}. ` +
        'Plugins are bootstrapped by the host (GUI) or by the headless entry point (mcp/acp/cli).',
    );
  }
  return factory(log, config);
}

function listConnectors() {
  return [...factories.keys()].sort();
}

/**
 * A session proxy for a type whose backend has not been forked yet (#317).
 *
 * `createConnector()` is synchronous, so the proxy is handed out immediately
 * and the child is started on the first method call. Once it is ready the real
 * factory (registered by the plugin's `ConnectorBridge`) builds the session and
 * every call is forwarded to it.
 */
const { EventEmitter } = require('events');

const LAZY_EMITTER_METHODS = new Set([
  'on', 'once', 'off', 'addListener', 'removeListener', 'removeAllListeners',
  'prependListener', 'prependOnceListener', 'emit',
  'listenerCount', 'listeners', 'rawListeners', 'eventNames',
  'setMaxListeners', 'getMaxListeners',
]);

const SESSION_EVENT_NAMES = ['output', 'disconnect', 'error', 'shellClose'];

function createLazySession({ type, kind, starter, log, config }) {
  const emitter = new EventEmitter();
  const target = { _type: type, _lazy: true, _emitter: emitter };
  let session = null;
  let inflight = null;

  // #338: subscriptions made on this cold proxy (before the child exists)
  // must survive the swap to the real session. Forward the real session's
  // events onto the local emitter; `error` with no local listener is dropped
  // instead of thrown (EventEmitter special case) so a session event can
  // never take the host down (#339).
  function forwardEvents(real) {
    if (!real || typeof real.on !== 'function') return;
    // A remote connector's `on` used to be undefined; it is an emitter now,
    // and an in-process session may be a genuine EventEmitter. Either way a
    // synchronous `.on` here is the subscription, not an RPC.
    for (const name of SESSION_EVENT_NAMES) {
      try {
        const ret = real.on(name, (payload) => {
          try {
            if (name === 'error' && emitter.listenerCount('error') === 0) return;
            emitter.emit(name, payload);
          } catch (_) {
            // A throwing local subscriber must not propagate into the real
            // session's emitter (and from there into whoever emitted).
          }
        });
        if (ret && typeof ret.catch === 'function') ret.catch(() => {});
      } catch (_) {
        // Real session refuses event subscription; method RPCs still work.
      }
    }
  }

  const ensure = () => {
    if (session) return Promise.resolve(session);
    if (!inflight) {
      inflight = Promise.resolve()
        .then(() => starter(type))
        .then(() => {
          const table = kind === 'desktop' ? desktopFactories : factories;
          const factory = table.get(type);
          const lazy = lazyFactories.get(type);
          if (!factory || (lazy && lazy.factory === factory)) {
            throw new Error(
              `No ${kind} registered for ${type} after the plugin backend started`,
            );
          }
          session = factory(log, config);
          forwardEvents(session);
          return session;
        })
        .catch((err) => {
          inflight = null;
          throw err;
        });
    }
    return inflight;
  };

  return new Proxy(target, {
    get(obj, prop) {
      if (prop === 'then' || typeof prop === 'symbol') return undefined;
      if (prop === '_type' || prop === '_lazy' || prop === '_emitter') return obj[prop];
      // #338: serve the EventEmitter interface locally. Subscriptions made
      // while cold are replayed onto the real session by forwardEvents();
      // the methods themselves never become RPCs to the child.
      if (LAZY_EMITTER_METHODS.has(prop)) {
        return (...args) => emitter[prop](...args);
      }
      if (prop === 'stream') return session ? session.stream : null;
      if (prop === 'isAlive') return () => {
        if (!session) return false;
        if (typeof session.isAlive === 'function') return session.isAlive();
        if (typeof session.isConnected === 'function') return session.isConnected();
        return session._connected !== false;
      };
      return async (...args) => {
        const real = await ensure();
        const value = real[prop];
        if (typeof value !== 'function') {
          // Same refusal the child gives a hot remote connector: never resolve
          // a call to a method the connector does not have with `undefined`.
          if (value === undefined) {
            throw Object.assign(
              new Error(`Connector '${type}' has no method '${String(prop)}'`),
              { code: 'CONNECTOR_METHOD_MISSING' },
            );
          }
          return value;
        }
        return value.apply(real, args);
      };
    },
    set() {
      return false;
    },
  });
}

/**
 * Reserve `type` with a lazy proxy. The first method call runs `starter`, which
 * forks the owning plugin; the plugin's own registration then replaces this
 * entry. Returns false when something already owns the type.
 */
function registerLazyConnector(type, starter, kind = 'connector') {
  if (typeof type !== 'string' || !type) throw new Error('registerLazyConnector: type is required');
  if (typeof starter !== 'function') throw new Error(`registerLazyConnector: starter for ${type} must be a function`);
  if (factories.has(type) || desktopFactories.has(type) || lazyFactories.has(type)) return false;
  const factory = (log, config) => createLazySession({ type, kind, starter, log, config });
  if (kind === 'desktop') desktopFactories.set(type, factory);
  else factories.set(type, factory);
  lazyFactories.set(type, { starter, factory, kind });
  return true;
}

/** Is `type` still owned by its not-yet-started lazy placeholder? */
function isLazy(type) {
  const lazy = lazyFactories.get(type);
  if (!lazy) return false;
  const table = lazy.kind === 'desktop' ? desktopFactories : factories;
  return table.get(type) === lazy.factory;
}

/** The real registration has taken over; forget the placeholder bookkeeping. */
function settleLazy(type) {
  lazyFactories.delete(type);
}

/**
 * Put a type back behind a lazy proxy after its backend was reaped (#319).
 * The dead remote connector may still occupy the slot, so this deliberately
 * overwrites it - the caller only does it for a plugin it just stopped while
 * nothing was attached to it.
 */
function rearmLazyConnector(type, starter) {
  if (typeof type !== 'string' || !type) return false;
  if (typeof starter !== 'function') return false;
  const kind = desktopFactories.has(type) ? 'desktop' : 'connector';
  const table = kind === 'desktop' ? desktopFactories : factories;
  const lazy = lazyFactories.get(type);
  if (lazy && table.get(type) === lazy.factory) return false;
  const factory = (log, config) => createLazySession({ type, kind, starter, log, config });
  table.set(type, factory);
  lazyFactories.set(type, { starter, factory, kind });
  return true;
}

/** Tests only: drop every registration. */
function resetConnectors() {
  factories.clear();
  desktopFactories.clear();
  lazyFactories.clear();
}

/**
 * Desktop (display-only) capability registry.
 *
 * Remote desktops are not connectors: the object they hand out has no
 * exec/execSudo, only a display stream. Registering them separately keeps
 * `runtime.createConnector()` honest for shells and file explorers.
 */
function registerDesktop(type, factory) {
  if (typeof type !== 'string' || !type) throw new Error('registerDesktop: type is required');
  if (typeof factory !== 'function') throw new Error(`registerDesktop: factory for ${type} must be a function`);
  desktopFactories.set(type, factory);
}

function hasDesktop(type) {
  return desktopFactories.has(type);
}

function createDesktop(type, log, config) {
  const factory = desktopFactories.get(type);
  if (!factory) {
    throw new Error(
      `No desktop registered for ${type}. ` +
        'Desktop plugins declare createDesktop(ctx); the host or the headless bootstrap registers them.',
    );
  }
  return factory(log, config);
}

function listDesktops() {
  return [...desktopFactories.keys()].sort();
}

module.exports = {
  registerConnector,
  hasConnector,
  createConnector,
  listConnectors,
  registerDesktop,
  hasDesktop,
  createDesktop,
  listDesktops,
  registerLazyConnector,
  rearmLazyConnector,
  isLazy,
  settleLazy,
  resetConnectors,
};
