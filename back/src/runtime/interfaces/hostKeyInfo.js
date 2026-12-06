/**
 * Published contract: SSH host-key fingerprint formatting.
 *
 * `keyInfo(keyType, base64)` is a pure function — no file I/O, no state — that
 * derives the SHA256/MD5 fingerprints and the randomart blob for a host key.
 * Plugins (the SSH connector) may only depend on `back/src/runtime/interfaces/**`,
 * so the pure helper is published here while the KnownHostsService that owns the
 * pinned-key store stays a stateful runtime service and is injected through ctx
 * (2027 layering rule; GitHub #272).
 *
 * Pure re-export — no behaviour lives here.
 */
const { keyInfo } = require('../services/knownHostsService');

module.exports = { keyInfo };
