/**
 * Tool runner: the single bridge between a protocol dispatch point and the
 * agent execution lifecycle.
 *
 * The lifecycle lives at the **entry**, not around the tool collection: each
 * protocol adapter's dispatch site (MCP `_handleToolCall`, ACP `tools/call` and
 * `session/prompt`, the built-in AI's `executeTool`) calls `runTool()` with the
 * tool name and a callback that performs the work. Tools themselves stay pure
 * schema + handler, and a handler can only be reached from inside `run()`.
 *
 * An earlier revision wrapped the tool collection instead (`wrapTools()`). It
 * worked, but it hid the lifecycle inside the handler signature and left two
 * ways to enter — wrapped, or the adapter's "not wrapped" fallback. Removed on
 * purpose: one entry shape, no marker, nothing to forget.
 */
const agentExecution = require('./agent');
const { createContext } = require('./context');
const { newRequestId, recordIngress, recordResult } = require('../audit/auditLog');

/**
 * Run one tool call through ingress -> decision -> result.
 *
 * @param {object}   options
 * @param {string}   options.name       tool name (verb/effect come from the policy tables)
 * @param {object}   [options.args]     raw tool arguments
 * @param {string}   options.source     'mcp' | 'acp' | 'ai' | ...
 * @param {string}   [options.agent]    agent identity, when the caller knows one
 * @param {array}    [options.rules]    policy rules override (tests / per-server config)
 * @param {object}   [options.env]      policy env (download dir, command rules…)
 * @param {function} [options.approval] (action, verdict) => boolean; absent = fail closed on 'ask'
 * @param {function} options.execute    the work; its result is returned unchanged
 */
function runTool({ name, args, source, agent, rules, env, approval, execute }) {
  const actor = { kind: 'agent' };
  if (agent) actor.id = agent;
  const context = createContext({ source, actor, toolName: name });
  context.args = args || {};
  if (rules !== undefined) context.rules = rules;
  if (env !== undefined) context.env = env;
  if (typeof approval === 'function') context.approval = approval;
  return agentExecution.run({ action: { tool: name }, context, execute });
}

/** Unknown tool name: ingress + failed result, no decision (nothing decided). */
function recordUnknownTool({ source, name, args, errorCode }) {
  const requestId = newRequestId();
  const tool = name == null ? null : name;
  recordIngress({ requestId, caller: source, tool, args });
  recordResult({ requestId, caller: source, tool, ok: false, errorCode });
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
  runTool,
  recordUnknownTool,
  recordParseError,
};
