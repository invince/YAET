/**
 * Audit step: the only place the execution layer calls the audit writers.
 * Every phase carries the same requestId and, when this execution was spawned
 * inside another, the parent's requestId.
 */
const { recordIngress, recordDecision, recordApproval, recordResult } = require('../audit/auditLog');

function envelope(context) {
  return {
    requestId: context.requestId,
    parentRequestId: context.parentRequestId || undefined,
    caller: context.source,
    agent: context.actor && context.actor.id,
  };
}

function ingress(context, fields) {
  return recordIngress({ ...envelope(context), ...fields });
}

function decision(context, fields) {
  return recordDecision({ ...envelope(context), ...fields });
}

function approval(context, fields) {
  return recordApproval({ ...envelope(context), ...fields });
}

function result(context, fields) {
  return recordResult({ ...envelope(context), ...fields });
}

module.exports = { ingress, decision, approval, result };
