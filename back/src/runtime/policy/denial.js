/**
 * Denial shapes shared by the policy decision point and the execution runners
 * (hint + POLICY_DENIED payload).
 */

function hintFor(action) {
  switch (action.verb) {
    case 'exec':
    case 'exec.detach':
      return 'Rewrite the command without destructive operations, or ask the user to run it in a terminal.';
    case 'files.delete':
      return 'Ask the user to delete it from the terminal or a file manager.';
    case 'files.write':
      return 'Write inside the AI download directory (~/yaet-downloads) or ask the user to move the file.';
    case 'session.attach':
      return 'Attach to a terminal connector (SSH/local) instead of a non-terminal profile.';
    default:
      return 'Ask the user to perform this action manually.';
  }
}

function policyDenialResult(action, verdict) {
  return {
    ok: false,
    code: 'POLICY_DENIED',
    error: `Execution policy denied ${action.tool}: ${verdict.reason}`,
    policyId: verdict.policyId,
    verb: action.verb,
    hint: hintFor(action),
  };
}

/**
 * A refusal that came from the approval step, not from policy.
 *
 * The agent must be able to tell "policy said no" from "a human said no" from
 * "nobody answered in time": the remediation is different (change the request vs
 * ask the user vs retry when someone is watching), and lumping them under
 * POLICY_DENIED teaches an autonomous agent that asking is pointless.
 */
const APPROVAL_CODES = {
  expired: 'APPROVAL_EXPIRED',
  cancelled: 'APPROVAL_CANCELLED',
};

function approvalDenialResult(action, verdict, reason) {
  const code = APPROVAL_CODES[reason] || 'APPROVAL_DENIED';
  return {
    ok: false,
    code,
    error: `Approval ${reason || 'denied'} for ${action.tool}: ${verdict.reason}`,
    policyId: verdict.policyId,
    verb: action.verb,
    hint: hintFor(action),
  };
}

module.exports = { hintFor, policyDenialResult, approvalDenialResult };
