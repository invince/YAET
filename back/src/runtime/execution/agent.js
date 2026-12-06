/**
 * AgentExecution is now a thin alias for the run loop in run.js. Kept so the
 * execution index and toolRunner keep importing one stable name.
 */
const { runAgent } = require('./run');

const AgentExecution = { run: runAgent };

module.exports = AgentExecution;
