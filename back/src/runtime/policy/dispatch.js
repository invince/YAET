/**
 * The dispatch pipeline — the one place a policy decision is turned into
 * (audit → decide → ask → run → audit).
 *
 * P1 scope (#275/#276/#277 groundwork):
 *   - every agent-facing tool call goes through here (see withPolicy);
 *   - three audit hooks exist (ingress / decision / result) but default to a
 *     no-op writer — #276 supplies the real one;
 *   - `ask` is supported and fails closed: a rule that returns `ask` with no
 *     approval channel available is a denial, never an allow (#277 wires the
 *     queue).
 *
 * Deliberately *not* a router: it holds no catalog of tool or ops names. The
 * caller supplies an Action plus a thunk, so a new entry point cannot be
 * silently un-gated by forgetting to register it.
 */
const { decide } = require('./decide');
const { DEFAULT_RULES } = require('./rules');
const { policyDenialResult } = require('./denial');

const NO_AUDIT = () => {};

/**
 * @param {object}   args.action    built by createAction (never by the caller's raw args)
 * @param {function} args.run       thunk that performs the real work
 * @param {array}    [args.rules]   rule set (defaults to the shipped Phase-A2 set)
 * @param {object}   [args.env]     policy env (home, localWriteRoots, commandRules…)
 * @param {function} [args.audit]   ({phase, action, verdict, result}) => void
 * @param {function} [args.approval] (action, verdict) => Promise<boolean>
 */
async function dispatch({ action, run, rules = DEFAULT_RULES, env = {}, audit, approval } = {}) {
  if (!action || typeof action !== 'object') throw new Error('dispatch: action is required');
  if (typeof run !== 'function') throw new Error('dispatch: run must be a function');

  // A broken audit writer must not change the decision. #276 revisits this for
  // `effect: privilege`, where a missing ingress record has to fail closed.
  const emit = async (event) => {
    if (typeof audit !== 'function') return;
    try {
      await audit(event);
    } catch (_) {
      /* deliberately swallowed; see comment above */
    }
  };

  await emit({ phase: 'ingress', action });

  const verdict = decide(action, rules, env);
  await emit({ phase: 'decision', action, verdict });

  if (verdict.decision === 'deny') return policyDenialResult(action, verdict);

  if (verdict.decision === 'ask') {
    if (typeof approval !== 'function') {
      return policyDenialResult(action, {
        policyId: verdict.policyId,
        reason: `${verdict.reason} (no approval channel is available)`,
      });
    }
    const approved = await approval(action, verdict);
    if (!approved) {
      return policyDenialResult(action, {
        policyId: verdict.policyId,
        reason: `${verdict.reason} (rejected by the user)`,
      });
    }
  }

  const result = await run();
  await emit({ phase: 'result', action, verdict, result });
  return result;
}

module.exports = { dispatch };
