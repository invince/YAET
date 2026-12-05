/**
 * withPolicy(tools, { origin }) — wrap a tool collection so every handler goes
 * through one Execution Policy decision point.
 *
 * Works for both shapes used in the codebase:
 *   - an array of { name, description, inputSchema, handler }
 *   - a plain object map { toolName: handler }
 *
 * `origin` is mandatory: a new adapter that forgets to inject it fails at
 * construction time, not at call time with a silent allow.
 */
const os = require('node:os');
const path = require('node:path');
const { assertOrigin, createAction } = require('./action');
const { decide } = require('./decide');
const { DEFAULT_RULES } = require('./rules');
const { dispatch } = require('./dispatch');
const { hintFor, policyDenialResult } = require('./denial');

const DEFAULT_LOCAL_WRITE_ROOT = path.join(os.homedir(), 'yaet-downloads');

function createPolicyEnv(overrides = {}) {
  const home = overrides.home || os.homedir();
  const roots = overrides.localWriteRoots
    || (overrides.downloadDir ? [overrides.downloadDir] : [path.join(home, 'yaet-downloads')]);
  return {
    home,
    localWriteRoots: roots,
    commandRules: overrides.commandRules,
    log: overrides.log,
    ...overrides,
  };
}

/**
 * Evaluate the policy for one call without invoking a handler.
 * @returns {{action: object, decision: string, policyId: string, reason: string}}
 */
function checkPolicy(toolName, args, { origin, rules = DEFAULT_RULES, env } = {}) {
  const action = createAction(toolName, args || {}, origin);
  const verdict = decide(action, rules, env || createPolicyEnv());
  return { action, ...verdict };
}

function wrapHandler(name, handler, context) {
  return async function policyWrapped(args = {}) {
    const action = createAction(name, args || {}, context.origin);
    return dispatch({
      action,
      rules: context.rules,
      env: context.env,
      audit: context.audit,
      approval: context.approval,
      run: () => handler(args),
    });
  };
}

function withPolicy(tools, options = {}) {
  const origin = assertOrigin(options.origin);
  const context = {
    origin,
    rules: options.rules || DEFAULT_RULES,
    env: options.env || createPolicyEnv(),
    // #276 supplies the audit writer; #277 supplies the approval queue.
    audit: options.audit,
    approval: options.approval,
  };

  if (Array.isArray(tools)) {
    return tools.map((tool) => ({
      ...tool,
      handler: wrapHandler(tool.name, tool.handler, context),
    }));
  }

  if (tools && typeof tools === 'object') {
    const out = {};
    for (const [name, value] of Object.entries(tools)) {
      if (typeof value === 'function') {
        out[name] = wrapHandler(name, value, context);
      } else if (value && typeof value.handler === 'function') {
        out[name] = { ...value, handler: wrapHandler(name, value.handler, context) };
      } else {
        out[name] = value;
      }
    }
    return out;
  }

  throw new Error('withPolicy: tools must be an array or an object map');
}

module.exports = {
  withPolicy,
  checkPolicy,
  policyDenialResult,
  createPolicyEnv,
  hintFor,
  DEFAULT_LOCAL_WRITE_ROOT,
};
