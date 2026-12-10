/**
 * Pure matching rules for the known_hosts store (#311).
 *
 * Lives on its own so the plugin child can apply the exact rules the host uses
 * without reading the file and without duplicating the comparison: the child
 * fetches the parsed entries once (a capability round-trip) and then answers
 * `verify()` synchronously, which is what ssh2's hostVerifier requires - it
 * cannot await a Promise.
 */

function hostToken(host, port) {
  const p = Number(port) || 22;
  return p === 22 ? String(host) : `[${host}]:${p}`;
}

/**
 * 'MATCH' | 'CHANGED' (same host+keyType, different key - possible MITM) |
 * 'UNKNOWN' (no entry for host, or no entry of this key type).
 */
function compare(entries, host, port, keyType, base64) {
  const token = hostToken(host, port);
  const bare = String(host);
  const list = Array.isArray(entries) ? entries : [];
  const candidates = list.filter(
    (e) => e && Array.isArray(e.hosts)
      && (e.hosts.includes(token) || (Number(port) === 22 && e.hosts.includes(bare))),
  );
  if (candidates.length === 0) return 'UNKNOWN';
  const sameType = candidates.filter((e) => e.keyType === keyType);
  if (sameType.length === 0) return 'UNKNOWN';
  return sameType.some((e) => e.base64 === base64) ? 'MATCH' : 'CHANGED';
}

module.exports = { hostToken, compare };
