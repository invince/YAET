/**
 * Action derivation for the execution layer. This is a thin adapter over
 * runtime/policy/action.js — the tool→verb→effect tables there remain the
 * single source of truth. No second mapping table lives here, and this module
 * stays audit-free.
 */
const { createAction } = require('../policy/action');

/**
 * @param {object} options
 * @param {string} options.tool   tool name (e.g. 'ssh_execute')
 * @param {object} [options.args] raw tool arguments
 * @param {object} [options.origin] policy origin; a caller is synthesized when absent
 * @returns {{tool:string, verb:string, effect:string, target:string|null, resource:string|null}}
 */
function normalizeAction({ tool, args, origin } = {}) {
  const action = createAction(tool, args || {}, origin || { caller: 'unknown' });
  return {
    tool: action.tool,
    verb: action.verb,
    effect: action.effect,
    target: action.target,
    resource: action.resource,
  };
}

module.exports = { normalizeAction };
