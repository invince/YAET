/**
 * OpenSSH `~/.ssh/config` import/export (roadmap A4).
 *
 * Pure text <-> profile-candidate mapping; no IO and no crypto here — the
 * caller (ops/profiles) owns reading profiles.json and encrypting the result.
 *
 * Parse semantics follow ssh(1) where it matters for import:
 *   - first obtained value wins per parameter among matching specific blocks
 *     (later blocks do not override earlier ones)
 *   - `Host *` blocks are defaults: specific-block values always beat them,
 *     they only fill parameters no specific block set (import-friendly
 *     deviation from ssh(1)'s strictly top-down first-value rule)
 *   - wildcard/negated patterns (`web*`, `!bad`) are not concrete hosts and
 *     are skipped as import candidates (`*` alone is the defaults block)
 *   - keys are case-insensitive; `key value` and `key=value` both accepted
 *
 * Candidate: { alias, hostName, user, port, identityFile, proxyJump }
 * Missing HostName defaults to the alias (ssh semantics); missing user,
 * port and identityFile stay undefined so the caller can report them.
 */

const DEFAULT_BLOCK = '*';

function parseBlockPatterns(rest) {
  return rest.split(/\s+/).filter(Boolean);
}

function isConcretePattern(pattern) {
  return pattern !== DEFAULT_BLOCK && !pattern.includes('*') && !pattern.includes('?') && !pattern.startsWith('!');
}

function parseSshConfig(text) {
  const defaults = {};
  const hosts = new Map(); // alias -> candidate (first-seen parameters win)

  let current = null; // { patterns, values } of the block being read
  const flush = () => {
    if (!current) return;
    const { patterns, values } = current;
    current = null;
    if (patterns.includes(DEFAULT_BLOCK)) {
      for (const [k, v] of Object.entries(values)) {
        if (!(k in defaults)) defaults[k] = v;
      }
    }
    for (const pattern of patterns) {
      if (!isConcretePattern(pattern)) continue;
      if (!hosts.has(pattern)) hosts.set(pattern, { alias: pattern, values: {} });
      const entry = hosts.get(pattern).values;
      for (const [k, v] of Object.entries(values)) {
        if (!(k in entry)) entry[k] = v; // first obtained value wins
      }
    }
  };

  for (const rawLine of String(text == null ? '' : text).split(/\r?\n/)) {
    const line = rawLine.replace(/(^|\s)#.*$/, '').trim(); // '#' starts a comment only at line start / after whitespace
    if (!line) continue;
    const m = /^([A-Za-z0-9]+)\s*(?:=\s*|\s+)(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim();
    if (key === 'host') {
      flush();
      current = { patterns: parseBlockPatterns(value), values: {} };
    } else if (key === 'include') {
      // Includes are resolved by the caller when reading from disk; a pure
      // text parse cannot expand them honestly. Skipped here.
      continue;
    } else if (current && !(key in current.values)) {
      current.values[key] = value;
    }
    // Options before the first Host block are global defaults in ssh_config;
    // treat them like Host * defaults.
    if (!current && key !== 'host' && !(key in defaults)) defaults[key] = value;
  }
  flush();

  const withDefaults = (values) => {
    const merged = { ...values };
    for (const [k, v] of Object.entries(defaults)) {
      if (!(k in merged)) merged[k] = v;
    }
    return merged;
  };

  return [...hosts.values()].map(({ alias, values }) => {
    const v = withDefaults(values);
    const port = v.port !== undefined ? Number.parseInt(v.port, 10) : undefined;
    return {
      alias,
      hostName: v.hostname || alias,
      user: v.user || undefined,
      port: Number.isFinite(port) ? port : undefined,
      identityFile: v.identityfile || undefined,
      proxyJump: v.proxyjump || undefined,
    };
  });
}

/**
 * Render SSH_TERMINAL profiles as OpenSSH Host blocks readable by `ssh -F`.
 * Only profiles with a host are exported; identity is written as a path
 * (never key material), jump hosts as the referenced profile's name when
 * resolvable, otherwise left out rather than guessing an address.
 */
function serializeSshConfig(profiles, resolveJumpName) {
  const blocks = [];
  for (const profile of profiles || []) {
    const sh = profile && profile.profileData && profile.profileData.SSH_TERMINAL;
    if (!sh || !sh.host) continue;
    const lines = [`Host ${profile.name}`];
    lines.push(`  HostName ${sh.host}`);
    if (sh.port) lines.push(`  Port ${sh.port}`);
    const user = sh.login;
    if (user) lines.push(`  User ${user}`);
    if (sh.privateKey && !String(sh.privateKey).includes('BEGIN')) {
      lines.push(`  IdentityFile ${sh.privateKey}`);
    }
    if (sh.jumperProfileId && typeof resolveJumpName === 'function') {
      const jump = resolveJumpName(sh.jumperProfileId);
      if (jump) lines.push(`  ProxyJump ${jump}`);
    }
    blocks.push(lines.join('\n'));
  }
  return blocks.length ? blocks.join('\n\n') + '\n' : '';
}

module.exports = { parseSshConfig, serializeSshConfig };
