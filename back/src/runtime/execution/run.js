/**
 * Agent execution loop: ingress -> decision -> (approval?) -> result.
 *
 * Everything that knows *what a step is* lives beside this file (decision.js,
 * audit.js). Adding a lifecycle step only edits runtime/execution/*; the four
 * protocol dispatch points keep calling runTool()/this runner unchanged.
 */
const { decide } = require('./decision');
const { ingress, decision, result } = require('./audit');
const { withExecutionContext } = require('./context');
const { denied, succeeded, failed } = require('./result');

async function runAgent({ action, args, context, execute }) {
  return withExecutionContext(context, async () => {
    const chosen = decide({ action, args, source: context.source, rules: context.rules, env: context.env });
    const decided = chosen.action;
    const verdict = chosen.verdict;

    const ingressOk = ingress(context, {
      tool: decided.tool,
      args,
      target: decided.target,
      verb: decided.verb,
      effect: decided.effect,
    });
    const decisionOk = decision(context, {
      tool: decided.tool,
      decision: verdict.decision,
      policyId: verdict.policyId,
      reason: verdict.reason,
      verb: decided.verb,
      effect: decided.effect,
      target: decided.target,
    });

    // Privilege escalation fails closed when the trail cannot be written: a
    // full/read-only disk must never silently allow a sudo action.
    if ((!ingressOk || !decisionOk) && decided.effect === 'privilege') {
      return denied(decided, {
        policyId: 'audit-unavailable',
        reason: 'The audit log could not be written for a privilege action.',
      });
    }

    if (verdict.decision === 'deny') return denied(decided, verdict);

    if (verdict.decision === 'ask') {
      if (typeof context.approval !== 'function') return denied(decided, verdict);
      if (!await context.approval(decided, verdict)) return denied(decided, verdict);
    }

    const startedAt = Date.now();
    try {
      const value = await execute();
      const s = succeeded(value);
      result(context, {
        tool: decided.tool,
        ok: s.ok,
        exitCode: s.exitCode,
        durationMs: Date.now() - startedAt,
      });
      return value;
    } catch (error) {
      const f = failed(error);
      result(context, {
        tool: decided.tool,
        ok: f.ok,
        exitCode: f.exitCode,
        errorCode: f.errorCode,
        durationMs: Date.now() - startedAt,
      });
      throw error;
    }
  });
}

module.exports = { runAgent };
