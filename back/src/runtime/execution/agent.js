/**
 * AgentExecution: the write-ahead policy/audit lifecycle for agent-originated
 * tool calls. Reuses checkPolicy (never re-implements the decision) and the
 * phase writers from auditLog.
 */
const { recordIngress, recordDecision, recordResult } = require('../audit/auditLog');
const { checkPolicy } = require('../policy/check');
const { createAction } = require('../policy/action');
const { withExecutionContext } = require('./context');
const { denied, succeeded, failed } = require('./result');

const AgentExecution = {
  async run({ action, context, execute }) {
    return withExecutionContext(context, async () => {
      const requestId = context.requestId;
      const caller = context.source;
      const agent = context.actor && context.actor.id;
      const args = context.args;

      // The verb/effect tables in runtime/policy/action.js are the single source
      // of truth. The caller's action only names the tool and carries the raw
      // args; it must never be able to relabel a privilege action as a read.
      const derived = createAction(action.tool, args || {}, {
        caller: context.source || 'unknown',
      });

      const ingressOk = recordIngress({
        requestId,
        parentRequestId: context.parentRequestId || undefined,
        caller,
        agent,
        tool: derived.tool,
        args,
        target: derived.target,
        verb: derived.verb,
        effect: derived.effect,
      });

      const verdict = checkPolicy(derived.tool, args, {
        origin: { caller: context.source || 'unknown' },
        rules: context.rules,
        env: context.env,
      });

      const decided = verdict.action || derived;

      const decisionOk = recordDecision({
        requestId,
        parentRequestId: context.parentRequestId || undefined,
        caller,
        agent,
        tool: decided.tool,
        decision: verdict.decision,
        policyId: verdict.policyId,
        reason: verdict.reason,
        verb: decided.verb,
        effect: decided.effect,
        target: decided.target,
      });

      // Privilege escalation fails closed when the audit trail cannot be
      // written: a full/read-only disk must never silently allow a sudo action.
      if ((!ingressOk || !decisionOk) && decided.effect === 'privilege') {
        return denied(decided, {
          policyId: 'audit-unavailable',
          reason: 'The audit log could not be written for a privilege action.',
        });
      }

      if (verdict.decision === 'deny') {
        return denied(decided, verdict);
      }

      if (verdict.decision === 'ask') {
        if (typeof context.approval === 'function') {
          const approved = await context.approval(decided, verdict);
          if (!approved) return denied(decided, verdict);
        } else {
          // No approval channel: fail closed instead of silently allowing.
          return denied(decided, verdict);
        }
      }

      const startedAt = Date.now();
      try {
        const result = await execute();
        const s = succeeded(result);
        recordResult({
          requestId,
          parentRequestId: context.parentRequestId || undefined,
          caller,
          agent,
          tool: action.tool,
          ok: s.ok,
          exitCode: s.exitCode,
          durationMs: Date.now() - startedAt,
        });
        return result;
      } catch (error) {
        const f = failed(error);
        recordResult({
          requestId,
          parentRequestId: context.parentRequestId || undefined,
          caller,
          agent,
          tool: action.tool,
          ok: f.ok,
          exitCode: f.exitCode,
          errorCode: f.errorCode,
          durationMs: Date.now() - startedAt,
        });
        throw error;
      }
    });
  },
};

module.exports = AgentExecution;
