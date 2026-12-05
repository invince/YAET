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
 * no adapter imports. See docs/2027 layering rules — `runtime/**` must not
 * know plugins exist.
 */

const factories = new Map();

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

/** Tests only: drop every registration. */
function resetConnectors() {
  factories.clear();
}

module.exports = { registerConnector, hasConnector, createConnector, listConnectors, resetConnectors };
