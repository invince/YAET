/**
 * Human lifecycle: ingress -> result. No policy, no approval — the person is
 * the principal. Privilege actions still refuse to run unaudited.
 */
const { withExecutionContext } = require('./context');
const { deriveAction, AUDIT_UNAVAILABLE } = require('./decision');
const trail = require('./audit');
const { finish } = require('./result');

const HumanExecution = {
  async run({ action, args, context, execute }) {
    const toolArgs = args || {};

    return withExecutionContext(context, async () => {
      // Same rule as the agent runner: verb/effect come from the policy tables,
      // never from whatever the caller labelled the action.
      const named = deriveAction({ tool: action.tool, args: toolArgs, source: context.source });

      const ingressOk = trail.ingress(context, {
        tool: named.tool,
        args: toolArgs,
        target: named.target,
        verb: named.verb,
        effect: named.effect,
      });

      if (!ingressOk && named.effect === 'privilege') {
        const error = new Error(AUDIT_UNAVAILABLE.reason);
        error.code = 'AUDIT_UNAVAILABLE';
        throw error;
      }

      return finish({ context, action: named, execute });
    });
  },
};

module.exports = HumanExecution;
