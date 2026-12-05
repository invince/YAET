/**
 * Rule matching for the execution policy. Pure: every input comes from the
 * Action and the `env` bag (home dir, local write roots, command rules…).
 */
const path = require('node:path');
const { isDangerousCommand, DEFAULT_COMMAND_RULES } = require('./command');

function asList(value) {
  if (value == null) return null;
  return Array.isArray(value) ? value : [value];
}

function matchOne(selector, actual, action, env) {
  if (selector == null) return true;
  if (typeof selector === 'function') return !!selector(actual, action, env);
  return asList(selector).includes(actual);
}

function expandHome(p, home) {
  const s = String(p || '');
  if (!home) return s;
  if (s === '~') return home;
  if (s.startsWith('~/')) return path.join(home, s.slice(2));
  return s;
}

function isInsideRoots(resource, roots, home) {
  if (!resource) return false;
  const target = path.resolve(expandHome(resource, home));
  for (const root of roots || []) {
    const base = path.resolve(expandHome(root, home));
    if (target === base || target.startsWith(base + path.sep)) return true;
  }
  return false;
}

function matchScope(scope, action, env) {
  if (scope == null) return true;
  if (typeof scope === 'function') return !!scope(action, env);
  switch (scope) {
    case 'local':
      return action.target === 'local';
    case 'remote':
      return action.target === 'remote';
    case 'inside-local':
      return action.target === 'local'
        && isInsideRoots(action.resource, env.localWriteRoots, env.home);
    case 'outside-local':
      // Only meaningful for writes that land on the local filesystem. Remote
      // writes are governed by the remote host, not by a local-dir sandbox.
      if (action.target !== 'local') return false;
      return !isInsideRoots(action.resource, env.localWriteRoots, env.home);
    default:
      return false;
  }
}

function matchCommand(command, action, env) {
  if (command == null) return true;
  if (typeof command === 'function') return !!command(action.resource, action, env);
  if (command === 'dangerous') {
    const rules = env.commandRules || DEFAULT_COMMAND_RULES;
    return isDangerousCommand(action.resource || '', rules, env.log);
  }
  if (command instanceof RegExp) return command.test(String(action.resource || ''));
  return String(action.resource || '') === String(command);
}

/**
 * @param {object} match  {effect?, verb?, target?, scope?, command?}
 * @param {object} action result of createAction()
 * @param {object} env    {home, localWriteRoots, commandRules, log?}
 */
function matches(match, action, env = {}) {
  const m = match || {};
  if (!matchOne(m.effect, action.effect, action, env)) return false;
  if (!matchOne(m.verb, action.verb, action, env)) return false;
  if (!matchOne(m.target, action.target, action, env)) return false;
  if (!matchScope(m.scope, action, env)) return false;
  if (!matchCommand(m.command, action, env)) return false;
  return true;
}

module.exports = {
  matches,
  isInsideRoots,
  expandHome,
};
