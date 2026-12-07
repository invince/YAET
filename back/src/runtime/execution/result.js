/**
 * Result shapes and the "run the work, then record how it ended" step shared by
 * both runners.
 *
 * The shared `finish()` is the point: if a result field is ever added, it is
 * added once here instead of in two near-identical try/catch blocks that will
 * drift apart.
 */
const { policyDenialResult, approvalDenialResult } = require('../policy/denial');
const trail = require('./audit');

function denied(action, verdict) {
  return policyDenialResult(action, verdict);
}

/** Same shape, different code: the decision came from a human, not from policy. */
function approvalDenied(action, verdict, reason) {
  return approvalDenialResult(action, verdict, reason);
}

function succeeded(result) {
  // A handler that reports failure in-band (exec results carry `ok: false` with
  // a non-zero exitCode) must not be recorded as a success.
  const inBand = result && typeof result === 'object' && typeof result.ok === 'boolean'
    ? result.ok
    : true;
  return {
    ok: inBand,
    exitCode: result && typeof result === 'object' && Object.prototype.hasOwnProperty.call(result, 'exitCode')
      ? result.exitCode
      : null,
  };
}

function failed(error) {
  return {
    ok: false,
    exitCode: error && Object.prototype.hasOwnProperty.call(error, 'exitCode') ? error.exitCode : null,
    errorCode: error && (error.code || error.name) ? (error.code || error.name) : 'ERROR',
  };
}

/**
 * Execute the work and write exactly one result entry, whatever happens.
 * Re-throws on failure so the caller keeps its own error handling.
 */
async function finish({ context, action, execute }) {
  const startedAt = Date.now();
  try {
    const value = await execute();
    const outcome = succeeded(value);
    trail.result(context, {
      tool: action.tool,
      ok: outcome.ok,
      exitCode: outcome.exitCode,
      durationMs: Date.now() - startedAt,
    });
    return value;
  } catch (error) {
    const outcome = failed(error);
    trail.result(context, {
      tool: action.tool,
      ok: outcome.ok,
      exitCode: outcome.exitCode,
      errorCode: outcome.errorCode,
      durationMs: Date.now() - startedAt,
    });
    throw error;
  }
}

module.exports = { denied, approvalDenied, succeeded, failed, finish };
