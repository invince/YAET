/**
 * withPolicy(tools, { origin }) — wrap a tool collection so every handler goes
 * through one Execution Policy decision point, with a write-ahead audit trail.
 *
 * Works for both shapes used in the codebase:
 *   - an array of { name, description, inputSchema, handler }
 *   - a plain object map { toolName: handler }
 *
 * `origin` is mandatory: a new adapter that forgets to inject it fails at
 * construction time, not at call time with a silent allow.
 *
 * Every wrapped call writes ingress -> decision -> result sharing one
 * requestId. A deny stops after decision (no result). The ingress is written
 * before the handler runs, so a killed process still leaves evidence.
 */
const os = require('node:os');
const path = require('node:path');
const { assertOrigin, createAction } = require('./action');
const { decide } = require('./decide');
const { DEFAULT_RULES } = require('./rules');
const { hintFor, policyDenialResult } = require('./denial');
const {
  createRequestContext,
  attachRequestContext,
  getRequestContext,
  recordIngress,
  recordDecision,
  recordResult,
  resolveTarget,
} = require('../audit/auditLog');

const DEFAULT_LOCAL_WRITE_ROOT = path.join(os.homedir(), 'yaet-downloads');
const POLICY_WRAPPED = Symbol.for('yaet.policy.wrapped');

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

function requestContextFor(args, context) {
  const existing = getRequestContext(args);
  // A finished chain must never be reused: adapters and agents can (and do)
  // pass the same args object twice — a retry, or a loop reusing one payload —
  // and swallowing the second call's audit lines would leave an execution with
  // no evidence at all.
  if (existing && !existing.resultWritten) return existing;
  const ctx = createRequestContext({ caller: context.origin.caller, agent: context.agent });
  attachRequestContext(args, ctx);
  return ctx;
}

function auditIngress(ctx, name, args, action) {
  if (ctx.ingressWritten) return true;
  ctx.ingressWritten = true;
  // resolveTarget() falls back to 'local'; for a remote file/session action
  // that fallback would be misleading, so prefer the action's target then.
  const resolved = resolveTarget(args);
  const target = resolved === 'local' && action?.target ? action.target : (resolved || action?.target);
  return recordIngress({
    requestId: ctx.requestId,
    caller: ctx.caller,
    agent: ctx.agent,
    tool: name,
    args,
    target,
    verb: action?.verb,
    effect: action?.effect,
  });
}

function auditDecision(ctx, name, action, verdict) {
  if (ctx.decisionWritten) return true;
  ctx.decisionWritten = true;
  return recordDecision({
    requestId: ctx.requestId,
    caller: ctx.caller,
    agent: ctx.agent,
    tool: name,
    decision: verdict.decision,
    policyId: verdict.policyId,
    reason: verdict.reason,
    verb: action.verb,
    effect: action.effect,
    target: action.target,
  });
}

function auditResult(ctx, name, result, error, startedAt) {
  if (ctx.resultWritten) return;
  ctx.resultWritten = true;
  recordResult({
    requestId: ctx.requestId,
    caller: ctx.caller,
    agent: ctx.agent,
    tool: name,
    ok: error ? false : (result && typeof result === 'object' && typeof result.ok === 'boolean' ? result.ok : !error),
    exitCode: result && Object.prototype.hasOwnProperty.call(result, 'exitCode')
      ? result.exitCode
      : (error && Object.prototype.hasOwnProperty.call(error, 'exitCode') ? error.exitCode : null),
    errorCode: error ? (error.code || error.name || 'ERROR') : undefined,
    durationMs: Date.now() - startedAt,
  });
}

function wrapHandler(name, handler, context) {
  const wrapped = async function policyWrapped(args = {}) {
    const ctx = requestContextFor(args, context);
    const startedAt = Date.now();
    const { action, decision, policyId, reason } = checkPolicy(name, args, context);

    const ingressOk = auditIngress(ctx, name, args, action);
    const decisionOk = auditDecision(ctx, name, action, { decision, policyId, reason });

    // Privilege escalation is the one effect that must fail closed when the
    // audit trail cannot be written: a full/read-only disk must never silently
    // allow a sudo action to proceed unaudited.
    if ((!ingressOk || !decisionOk) && action.effect === 'privilege') {
      return policyDenialResult(action, {
        policyId: 'audit-unavailable',
        reason: 'The audit log could not be written for a privilege action.',
      });
    }

    if (decision === 'deny') {
      return policyDenialResult(action, { policyId, reason });
    }

    if (decision === 'ask') {
      if (typeof context.approval === 'function') {
        const approved = await context.approval(action, { policyId, reason });
        if (!approved) {
          return policyDenialResult(action, { policyId, reason });
        }
      } else {
        // No approval channel: fail closed instead of silently allowing.
        return policyDenialResult(action, { policyId, reason });
      }
    }

    try {
      const result = await handler(args);
      auditResult(ctx, name, result, null, startedAt);
      return result;
    } catch (error) {
      auditResult(ctx, name, null, error, startedAt);
      throw error;
    }
  };
  wrapped[POLICY_WRAPPED] = true;
  return wrapped;
}

function withPolicy(tools, options = {}) {
  const origin = assertOrigin(options.origin);
  const context = {
    origin,
    agent: options.agent,
    approval: options.approval,
    rules: options.rules || DEFAULT_RULES,
    env: options.env || createPolicyEnv(),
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
  POLICY_WRAPPED,
};
