const { createContext } = require('./context');
const agentExecution = require('./agent');
const humanExecution = require('./human');

function runAgent(options) {
  return agentExecution.run(options);
}

function runHuman(options) {
  return humanExecution.run(options);
}

module.exports = {
  agentExecution,
  humanExecution,
  createContext,
  runAgent,
  runHuman,
};
