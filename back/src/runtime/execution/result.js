/**
 * Result shapes shared by the agent and human runners.
 */
const { policyDenialResult } = require('../policy/denial');

function denied(action, verdict) {
  return policyDenialResult(action, verdict);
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

module.exports = { denied, succeeded, failed };
