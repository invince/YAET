/**
 * HumanExecution: the audit-only lifecycle for human (IPC/CLI) actions. No
 * policy decision and no approval channel — only ingress + result. Privilege
 * actions still fail closed when the audit trail cannot be written.
 */
const { deriveAction } = require('./decision');
const { ingress, result } = require('./audit');
const { withExecutionContext } = require('./context');
const { succeeded, failed } = require('./result');

const HumanExecution = {
  async run({ action, args, context, execute }) {
    return withExecutionContext(context, async () => {
      // Same rule as the agent runner: verb/effect come from the policy tables,
      // never from whatever the caller labelled the action.
      const decided = deriveAction({ action, args, source: context.source });

      const ingressOk = ingress(context, {
        tool: decided.tool,
        args,
        target: decided.target,
        verb: decided.verb,
        effect: decided.effect,
      });

      if (!ingressOk && decided.effect === 'privilege') {
        const error = new Error('The audit log could not be written for a privilege action.');
        error.code = 'AUDIT_UNAVAILABLE';
        throw error;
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
  },
};

module.exports = HumanExecution;
