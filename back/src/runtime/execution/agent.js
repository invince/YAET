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
const { denied, finish } = require('./result');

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
        // No approval channel means no UI to ask. headless:"allow" is the
        // explicit guardrail switch (validated against acknowledgeRisk at
        // policy load); otherwise fail closed instead of waiting on a timeout.
        if (typeof context.approval !== 'function') {
          if (!(defaults && defaults.headless === 'allow' && acknowledged)) {
            return denied(decided, verdict);
          }
        } else if (!(defaults && defaults.ui === 'allow')) {
          const approved = await context.approval(decided, verdict);
          if (!approved) return denied(decided, verdict);
        }
      }

      return finish({ context, action: decided, execute });
    });
  },
};

module.exports = AgentExecution;
