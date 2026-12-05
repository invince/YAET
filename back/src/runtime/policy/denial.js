/**
 * Denial shapes shared by the dispatcher and the tool wrapper.
 * Kept in its own module so dispatch.js and withPolicy.js can both use it
 * without a circular require.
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

module.exports = { hintFor, policyDenialResult };
