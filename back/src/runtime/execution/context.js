/**
 * Execution context: the per-request bag that flows through an execution,
 * carried across async boundaries with node:async_hooks.AsyncLocalStorage.
 */
const { AsyncLocalStorage } = require('node:async_hooks');
const { newRequestId } = require('../audit/auditLog');

const als = new AsyncLocalStorage();

/**
 * @param {object} options
 * @param {'mcp'|'acp'|'ai'|'ipc'|'cli'} [options.source]
 * @param {{kind:'agent'|'user'|'system', id?:string}} [options.actor]
 * @param {string} [options.toolName]
 * @param {string} [options.requestId]  explicit id; defaults to newRequestId()
 * @param {string} [options.sessionId]
 * @param {string} [options.parentRequestId]  explicit parent; defaults to the
 *   nearest enclosing context's id (from the async-local store).
 */
function createContext({ source, actor, toolName, requestId, sessionId, parentRequestId } = {}) {
  return {
    source: source || null,
    actor: actor || null,
    toolName: toolName || null,
    requestId: requestId || newRequestId(),
    sessionId: sessionId || null,
    parentRequestId: parentRequestId || currentRequestId(),
  };
}

function withExecutionContext(context, fn) {
  return als.run(context, fn);
}

function currentRequestId() {
  const ctx = als.getStore();
  return ctx ? ctx.requestId : null;
}

module.exports = { createContext, withExecutionContext, currentRequestId };
