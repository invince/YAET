/**
 * Agent lifecycle: ingress -> decision -> (approval) -> result.
 *
 * The only place an agent tool call gets a policy decision and audit rows.
 * Adding a lifecycle step means editing runtime/execution/* and nothing at the
 * four dispatch sites (adapter/mcp/server.js, adapter/acp/server.js ×2,
 * adapter/ai/toolDefinitions.js executeTool).
 *
 * A deny stops after the decision line: an ingress with no result is our
 * evidence that something died mid-flight, so a denial must not fake one.
 */
const { withExecutionContext } = require('./context');
const { deriveAction, decide, auditUnavailable, AUDIT_UNAVAILABLE } = require('./decision');
const trail = require('./audit');
const { denied, approvalDenied, finish } = require('./result');

const APPROVAL_DECISIONS = new Set(['denied', 'expired', 'cancelled']);

/**
 * Ask the host's approval channel and normalise whatever it returns.
 *
 * `true` / `false` is the original contract and still works. A UI that can say
 * *why* — the prompt timed out, the user closed it, the user clicked deny —
 * returns `{approved, reason}`; the reason becomes the audit `decision` so an
 * agent can tell "retry when someone is watching" from "do not ask again".
 * A throwing channel is treated as a cancellation: fail closed, and say so.
 */
async function askApproval(context, action, verdict) {
  let answer;
  try {
    answer = await context.approval(action, verdict);
  } catch {
    return { approved: false, decision: 'cancelled', reason: 'cancelled' };
  }
  if (answer && typeof answer === 'object') {
    if (answer.approved) return { approved: true, decision: 'granted' };
    const reason = APPROVAL_DECISIONS.has(answer.reason) ? answer.reason : 'denied';
    return { approved: false, decision: reason, reason };
  }
  return answer
    ? { approved: true, decision: 'granted' }
    : { approved: false, decision: 'denied', reason: 'denied' };
}

const AgentExecution = {
  async run({ action, args, context, execute }) {
    const toolArgs = args || {};

    return withExecutionContext(context, async () => {
      const named = deriveAction({ tool: action.tool, args: toolArgs, source: context.source });
      const ingressOk = trail.ingress(context, {
        tool: named.tool,
        args: toolArgs,
        target: named.target,
        verb: named.verb,
        effect: named.effect,
      });

      const { action: decided, verdict } = decide({
        action: named,
        rules: context.rules,
        env: context.env,
      });
      const decisionOk = trail.decision(context, {
        tool: decided.tool,
        decision: verdict.decision,
        policyId: verdict.policyId,
        reason: verdict.reason,
        verb: decided.verb,
        effect: decided.effect,
        target: decided.target,
      });

      // Privilege escalation must not proceed unaudited: a full or read-only
      // disk is not a reason to let a sudo action run without evidence.
      if (auditUnavailable(decided, ingressOk, decisionOk)) {
        return denied(decided, AUDIT_UNAVAILABLE);
      }

      if (verdict.decision === 'deny') return denied(decided, verdict);

      if (verdict.decision === 'ask') {
        const defaults = context.env && context.env.policyDefaults;
        const acknowledged = !!(context.env && context.env.policyAcknowledgedRisk);
        const approvalFields = {
          tool: decided.tool,
          policyId: verdict.policyId,
          reason: verdict.reason,
          verb: decided.verb,
          effect: decided.effect,
          target: decided.target,
        };
        // No approval channel means no UI to ask. headless:"allow" is the
        // explicit guardrail switch (validated against acknowledgeRisk at
        // policy load); otherwise fail closed instead of waiting on a timeout.
        if (typeof context.approval !== 'function') {
          if (!(defaults && defaults.headless === 'allow' && acknowledged)) {
            trail.approval(context, { ...approvalFields, decision: 'denied', via: 'headless',
              reason: `${verdict.reason} (no approval channel)` });
            return approvalDenied(decided, verdict, 'denied');
          }
          trail.approval(context, { ...approvalFields, decision: 'granted', via: 'headless-allow' });
        } else if (defaults && defaults.ui === 'allow') {
          trail.approval(context, { ...approvalFields, decision: 'granted', via: 'ui-allow' });
        } else {
          const answer = await askApproval(context, decided, verdict);
          // The approval mechanism itself failing must fail closed, and must be
          // recorded as such rather than as a policy refusal.
          trail.approval(context, { ...approvalFields, decision: answer.decision });
          if (!answer.approved) return approvalDenied(decided, verdict, answer.reason);
        }
      }

      return finish({ context, action: decided, execute });
    });
  },
};

module.exports = AgentExecution;
