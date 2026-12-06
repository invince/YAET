/**
 * Command-text analysis for the execution policy.
 *
 * This is the single implementation of the dangerous-command heuristics that
 * used to live only in ApprovalManager. It stays user-configurable
 * (dangerousCommands / dangerousPatterns from settings) but is no longer the
 * security foundation: the policy verbs decide first, this only classifies an
 * `exec` action.
 */

const DEFAULT_DANGEROUS_COMMANDS = ['rm', 'dd', 'shutdown', 'reboot', 'mkfs', 'fdisk', 'format', 'sudo', 'su', 'passwd', 'kill', 'pkill', 'systemctl'];
const DEFAULT_DANGEROUS_PATTERNS = ['rm\\s+-rf\\s+/', '>\\s*/dev/sd', 'dd\\s+if=', 'chmod\\s+777', 'chown\\s+[^:]+:', 'wget\\s+http.*\\|\\s*bash', 'curl\\s+http.*\\|\\s*bash'];

// Leading wrappers that don't change what actually runs (`sudo rm`, `nohup kill`).
const WRAPPER_COMMANDS = new Set(['sudo', 'su', 'env', 'nohup', 'time', 'nice']);

// P0-4: caps for user-supplied safetyRules. True ReDoS detection is infeasible
// without a native engine (e.g. re2), so over-long / over-many /
// nested-quantifier patterns are discarded with a warning instead.
const MAX_DANGEROUS_PATTERNS = 50;
const MAX_PATTERN_LENGTH = 200;
const MAX_DANGEROUS_COMMANDS = 100;
// Classic catastrophic-backtracking shape: a quantified group that is itself
// quantified — `(a+)+`, `(x*)*`, `(a+|b)+`. Linear groups like `(a|b)+` pass.
const NESTED_QUANTIFIER = /\([^()]*[+*{][^()]*\)[+*{?]/;

const DEFAULT_COMMAND_RULES = Object.freeze({
  mode: 'auto',
  dangerousCommands: DEFAULT_DANGEROUS_COMMANDS,
  dangerousPatterns: DEFAULT_DANGEROUS_PATTERNS,
});

/**
 * Compile user-supplied rules once and drop anything invalid / over-long /
 * over-many / ReDoS-shaped. Dropping is fail-closed for availability (the loop
 * keeps running) and fail-open only for that single pattern — never for the
 * whole gate.
 */
function sanitizeCommandRules(raw, log) {
  const source = raw || DEFAULT_COMMAND_RULES;
  const mode = source.mode || 'auto';
  const dangerousCommands = Array.isArray(source.dangerousCommands)
    ? source.dangerousCommands.filter((c) => typeof c === 'string' && c.length > 0).slice(0, MAX_DANGEROUS_COMMANDS)
    : [];
  let patterns = Array.isArray(source.dangerousPatterns) ? source.dangerousPatterns : [];
  if (patterns.length > MAX_DANGEROUS_PATTERNS) {
    log?.warn?.(`ApprovalManager: too many dangerousPatterns (${patterns.length}), keeping first ${MAX_DANGEROUS_PATTERNS}`);
    patterns = patterns.slice(0, MAX_DANGEROUS_PATTERNS);
  }
  const compiled = [];
  for (const p of patterns) {
    if (typeof p !== 'string' || p.length === 0) continue;
    if (p.length > MAX_PATTERN_LENGTH) {
      log?.warn?.(`ApprovalManager: dropping over-long dangerousPattern (${p.length} chars)`);
      continue;
    }
    if (NESTED_QUANTIFIER.test(p)) {
      log?.warn?.(`ApprovalManager: dropping nested-quantifier dangerousPattern: ${p}`);
      continue;
    }
    try {
      compiled.push(new RegExp(p));
    } catch (_) {
      log?.warn?.(`ApprovalManager: dropping invalid dangerousPattern: ${p}`);
    }
  }
  return { mode, dangerousCommands, dangerousPatterns: patterns, _compiled: compiled };
}

/**
 * True when a shell command string hits a dangerous command word or pattern.
 * Compound lines are judged per segment so `echo hi; rm -rf /` is caught.
 */
function isDangerousCommand(rawCommand, rules, log) {
  const raw = rawCommand == null ? '' : rawCommand;
  // Normalize full-width / non-breaking spaces so `rm　-rf` can't dodge the split.
  const cmd = String(raw).replace(/[\u3000\u00A0]/g, ' ');
  const source = rules || DEFAULT_COMMAND_RULES;
  const dangerous = source.dangerousCommands || [];
  // Prefer precompiled patterns; fall back to on-the-fly compile (with
  // try/catch) for ad-hoc rules objects.
  let compiled = source._compiled;
  if (!compiled) {
    compiled = [];
    for (const p of (source.dangerousPatterns || [])) {
      try {
        compiled.push(new RegExp(p));
      } catch (_) {
        // P0-4: a bad user-supplied pattern must not crash the loop.
        log?.warn?.(`ApprovalManager: ignoring invalid dangerousPattern: ${p}`);
      }
    }
  }
  // Split compound shell lines so `echo hi; rm -rf /` or `a && b` are judged
  // per segment, not just by the first word of the whole string.
  const segments = cmd.split(/;|\r?\n|&&|\|\|/);
  for (const seg of segments) {
    const tokens = seg.trim().split(/\s+/).filter(Boolean);
    let i = 0;
    while (i < tokens.length) {
      const base = tokens[i].split('/').pop().toLowerCase();
      if (base === 'sudo' || base === 'su') {
        i++;
        // Skip sudo flags (`-u`, `-E`, ...) and `-u <user>` values.
        while (i < tokens.length && tokens[i].startsWith('-')) {
          const flag = tokens[i].toLowerCase();
          i++;
          if ((flag === '-u' || flag === '--user') && i < tokens.length) i++;
        }
        // `sudo`, `sudo -i`, `su -`: nothing is left to judge and the target is
        // root, so the wrapper is worse than what it wraps. Judging only the
        // wrapped command let these through.
        if (i >= tokens.length) return true;
        continue;
      }
      if (WRAPPER_COMMANDS.has(base)) { i++; continue; }
      // Skip `VAR=val` env assignments: `FOO=1 rm ...`.
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) { i++; continue; }
      // Family binaries: the list names `mkfs`, the dangerous binary is
      // `mkfs.ext4` / `mkfs.xfs` / ... `format.com` on Windows.
      if (dangerous.includes(base) || dangerous.some((d) => base.startsWith(`${d}.`))) return true;
      break;
    }
  }
  for (const re of compiled) {
    if (re.test(cmd)) return true;
  }
  return false;
}

module.exports = {
  DEFAULT_DANGEROUS_COMMANDS,
  DEFAULT_DANGEROUS_PATTERNS,
  DEFAULT_COMMAND_RULES,
  WRAPPER_COMMANDS,
  MAX_DANGEROUS_PATTERNS,
  MAX_PATTERN_LENGTH,
  MAX_DANGEROUS_COMMANDS,
  NESTED_QUANTIFIER,
  sanitizeCommandRules,
  isDangerousCommand,
};
