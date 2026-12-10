/**
 * Default Phase-A2 rule set: allow / deny only (no `ask`, no grants yet).
 *
 * Order matters: the first matching rule wins. Everything not matched is
 * allowed by decide()'s default.
 *
 *   verb = exec and dangerous command            -> deny
 *   verb = files.delete                          -> deny
 *   verb = files.write outside the local scope   -> deny
 *   verb = session.attach, non-terminal profile   -> deny
 *   effect = privilege                           -> allow (until Phase B can ask)
 *   anything else                                -> allow
 */
const { VERB, EFFECT } = require('./action');

const DEFAULT_RULES = Object.freeze([
  {
    id: 'deny-exec-dangerous-command',
    decision: 'deny',
    reason: 'The command matches the dangerous-command rules.',
    match: { verb: VERB.EXEC, command: 'dangerous' },
  },
  {
    id: 'deny-files-delete',
    decision: 'deny',
    reason: 'File deletion is blocked by the execution policy.',
    match: { verb: VERB.FILES_DELETE },
  },
  {
    id: 'deny-files-write-outside-local-scope',
    decision: 'deny',
    reason: 'Local writes are restricted to the AI download directory.',
    // The write *class*, not one verb: files.write, files.download, rename,
    // copy, move… The scope matcher only fires when the write lands locally.
    match: { effect: EFFECT.WRITE, scope: 'outside-local' },
  },
  {
    id: 'deny-session-attach-non-terminal',
    decision: 'deny',
    reason: 'Only terminal connectors can hold a persistent agent session.',
    // 'non-terminal' is produced when the caller can classify the profile
    // type up front; otherwise the session handler enforces it after resolving.
    match: { verb: VERB.SESSION_ATTACH, target: 'non-terminal' },
  },
  {
    id: 'allow-privilege',
    decision: 'allow',
    reason: 'Privilege escalation stays allowed until an ask mechanism exists.',
    match: { effect: EFFECT.PRIVILEGE },
  },
]);

module.exports = { DEFAULT_RULES };
