/**
 * Tool runner: adapts a tool collection to the AgentExecution lifecycle.
 *
 * `wrapTools` replaces the old withPolicy wrapper for agent-facing tool sets:
 * every handler runs through one ingress -> decision -> result chain owned by
 * execution. Handlers that are not pre-wrapped (protocol adapters may register
 * bare test tools) go through `runTool` too, so a protocol layer never writes
 * audit lines itself.
 */
const agentExecution = require('./agent');
const { createContext } = require('./context');
const { newRequestId, recordIngress, recordResult } = require('../audit/auditLog');

const EXECUTION_WRAPPED = Symbol.for('yaet.execution.wrapped');

function runTool({ name, args, source, agent, rules, env, approval, execute }) {
  const actor = { kind: 'agent' };
  if (agent) actor.id = agent;
  const context = createContext({
    source,
    actor,
    toolName: name,
  });
  context.args = args || {};
  if (rules !== undefined) context.rules = rules;
  if (env !== undefined) context.env = env;
  if (typeof approval === 'function') context.approval = approval;
  return agentExecution.run({ action: { tool: name }, context, execute });
}

function wrapHandler(name, handler, options) {
  const wrapped = async function executionWrapped(args = {}) {
    return runTool({
      name,
      args,
      source: options.source,
      agent: options.agent,
      rules: options.rules,
      env: options.env,
      approval: options.approval,
      execute: () => handler(args),
    });
  };
  wrapped[EXECUTION_WRAPPED] = true;
  return wrapped;
}

function wrapTools(tools, options = {}) {
  if (Array.isArray(tools)) {
    return tools.map((tool) => ({
      ...tool,
      handler: wrapHandler(tool.name, tool.handler, options),
    }));
  }

  if (tools && typeof tools === 'object') {
    const out = {};
    for (const [name, value] of Object.entries(tools)) {
      if (typeof value === 'function') {
        out[name] = wrapHandler(name, value, options);
      } else if (value && typeof value.handler === 'function') {
        out[name] = { ...value, handler: wrapHandler(name, value.handler, options) };
      } else {
        out[name] = value;
      }
    }
    return out;
  }

  throw new Error('wrapTools: tools must be an array or an object map');
}

function isExecutionWrapped(handler) {
  return !!(handler && handler[EXECUTION_WRAPPED]);
}

function recordUnknownTool({ source, name, args, errorCode }) {
  const requestId = newRequestId();
  const caller = source;
  const tool = name == null ? null : name;
  recordIngress({ requestId, caller, tool, args });
  recordResult({ requestId, caller, tool, ok: false, errorCode });
}

/**
 * A malformed JSON-RPC line has always left a single ingress entry (no result)
 * at the protocol boundary. Keep that evidence exactly, but write it from the
 * execution layer so adapters no longer import the audit module.
 */
function recordParseError({ source, error }) {
  return recordIngress({
    requestId: newRequestId(),
    caller: source,
    tool: null,
    args: { parseError: error && error.message },
  });
}

module.exports = {
  EXECUTION_WRAPPED,
  runTool,
  wrapTools,
  isExecutionWrapped,
  recordUnknownTool,
  recordParseError,
};
