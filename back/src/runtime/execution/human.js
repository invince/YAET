/**
 * HumanExecution: the audit-only lifecycle for human (IPC/CLI) actions. No
 * policy decision and no approval channel — only ingress + result. Privilege
 * actions still fail closed when the audit trail cannot be written.
 */
const { recordIngress, recordResult } = require('../audit/auditLog');
const { createAction } = require('../policy/action');
const { withExecutionContext } = require('./context');
const { succeeded, failed } = require('./result');

const HumanExecution = {
  async run({ action, context, execute }) {
    return withExecutionContext(context, async () => {
      const requestId = context.requestId;
      const caller = context.source;
      const agent = context.actor && context.actor.id;
      const args = context.args;

      // Same rule as the agent runner: verb/effect come from the policy tables,
      // never from whatever the caller labelled the action.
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

      if (!ingressOk && derived.effect === 'privilege') {
        const error = new Error('The audit log could not be written for a privilege action.');
        error.code = 'AUDIT_UNAVAILABLE';
        throw error;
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

module.exports = HumanExecution;
