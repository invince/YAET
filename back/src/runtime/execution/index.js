const { createContext } = require('./context');
const agentExecution = require('./agent');
const humanExecution = require('./human');

// Two explicit entries, no boolean flags: the security difference between an
// agent call and a human action stays visible at the call site.
module.exports = {
  agentExecution,
  humanExecution,
  createContext,
  runAgent: (options) => agentExecution.run(options),
  runHuman: (options) => humanExecution.run(options),
};
