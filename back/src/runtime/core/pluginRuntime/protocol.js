/**
 * Wire format for the plugin runtime (#306 D1-a).
 *
 * Everything that crosses the process boundary is JSON-safe. Two values are
 * not: `Buffer` (structured clone would turn it into a `Uint8Array` and lose
 * the type) and `Error` (clone keeps only a subset of its fields). Both get an
 * explicit marker so the receiver can rebuild the original shape.
 *
 * Field names are frozen: later phases add messages, never rename these.
 *
 * #306 D1-b added express route proxying (append-only, no existing field
 * changed). The new messages are:
 *
 *   child -> main
 *     {t:'express.register', id, method, path}
 *     {t:'express.result', id, ok, head?, error?}
 *     {t:'express.chunk', id, data}          // Buffer, via __buf
 *     {t:'express.chunkEnd', id}
 *     {t:'express.failed', id, error}
 *
 *   main -> child
 *     {t:'express.register.result', id, ok, error?}
 *     {t:'express.call', id, method, url, headers, params, bodyMode, body}
 *     {t:'express.body.chunk', id, data}     // Buffer, via __buf
 *     {t:'express.body.end', id}
 *
 * #306 D1-c added terminal and session proxying (append-only). The new
 * messages are:
 *
 *   child -> main
 *     {t:'terminal.register', id, meta:{type, cols, rows}}
 *     {t:'terminal.unregister', id}
 *     {t:'session.register', id, type, owner, events}
 *     {t:'session.unregister', id}
 *     {t:'session.event', id, name, payload}   // payload: {data,error,code}
 *     {t:'session.call.result', id, callId, ok, value?, error?}
 *
 *   main -> child
 *     {t:'terminal.input', id, data}
 *     {t:'terminal.resize', id, cols, rows}
 *     {t:'terminal.close', id}
 *     {t:'terminal.meta', id, cols, rows}      // the core's queued resize
 *     {t:'session.call', id, callId, method, args}
 *
 * #306 D1-d added connector factory proxying (append-only). The new messages are:
 *
 *   child -> main
 *     {t:'connector.register', type}
 *     {t:'connector.created', callId, handleId}
 *     {t:'connector.call.result', callId, ok, value?, error?}
 *
 *   main -> child
 *     {t:'connector.create', callId, type, config}
 *     {t:'connector.call', callId, handleId, method, args}
 *
 * #337: error envelopes carry `details` (and `cause` when present) so a
 * connector failure such as HOST_KEY_UNKNOWN keeps the host/port/fingerprint
 * payload it was thrown with. An `Error`'s custom fields are not enumerable
 * own properties, so they are serialized explicitly here instead of relying
 * on structured clone. `details`/`cause` are encoded recursively like every
 * other value (a `cause` that is itself an Error becomes a nested __err).
 *
 * #338: connector session events (append-only):
 *
 *   child -> main
 *     {t:'connector.event', handleId, name, payload:{data,error,code,...}}
 *
 * #306 D2 added the permission-model status report (append-only). The new
 * message is:
 *
 *   child -> main
 *     {t:'sandbox.status', sandboxed, permission}
 *       // sent before {t:'ready'}; sandboxed is true only when the child
 *       // really got ERR_ACCESS_DENIED reading outside its allowlist.
 *       // `permission` is whether process.permission exists. This reports
 *       // Node's permission model (file + process surface) - network access
 *       // is not covered by it.
 */

const VERSION = 1;

function encode(value) {
  if (Buffer.isBuffer(value)) {
    return { __buf: value.toString('base64') };
  }
  if (value instanceof Error) {
    const err = {
      name: value.name,
      message: value.message,
      code: value.code,
      stack: value.stack,
    };
    if (value.details !== undefined) err.details = encode(value.details);
    if (value.cause !== undefined) err.cause = encode(value.cause);
    return { __err: err };
  }
  if (Array.isArray(value)) {
    return value.map(encode);
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) {
      out[key] = encode(value[key]);
    }
    return out;
  }
  return value;
}

function decode(value) {
  if (Array.isArray(value)) {
    return value.map(decode);
  }
  if (value && typeof value === 'object') {
    if (typeof value.__buf === 'string') {
      return Buffer.from(value.__buf, 'base64');
    }
    if (value.__err && typeof value.__err === 'object') {
      const err = new Error(value.__err.message);
      if (value.__err.name) err.name = value.__err.name;
      if (value.__err.code !== undefined) err.code = value.__err.code;
      if (value.__err.stack) err.stack = value.__err.stack;
      if (value.__err.details !== undefined) err.details = decode(value.__err.details);
      if (value.__err.cause !== undefined) err.cause = decode(value.__err.cause);
      return err;
    }
    const out = {};
    for (const key of Object.keys(value)) {
      out[key] = decode(value[key]);
    }
    return out;
  }
  return value;
}

/**
 * Plain-object error envelope for the `{code, message}` call sites. Built
 * explicitly (never spread from an Error: `message`/`code`/`details` are not
 * enumerable): code falls back to `fallbackCode`, `details` and `cause` are
 * carried through untouched when the thrown error has them (#337).
 */
function serializeError(err, fallbackCode) {
  const out = {
    code: (err && err.code) || fallbackCode || 'PLUGIN_CALL_FAILED',
    message: (err && err.message) || String(err),
  };
  if (err && err.details !== undefined) out.details = err.details;
  if (err && err.cause !== undefined) out.cause = err.cause;
  return out;
}

/**
 * Inverse of serializeError on the receiving side. An already-decoded Error
 * (from a __err marker) is returned as-is - protocol.decode re-attached its
 * details/cause. A plain envelope becomes an Error with code/details/cause
 * copied over verbatim (no deep-copy special-casing).
 */
function rebuildError(value, fallbackMessage, fallbackCode) {
  if (value instanceof Error) return value;
  const err = new Error((value && value.message) || fallbackMessage);
  err.code = (value && value.code) || fallbackCode;
  if (value && value.details !== undefined) err.details = value.details;
  if (value && value.cause !== undefined) err.cause = value.cause;
  return err;
}

module.exports = { VERSION, encode, decode, serializeError, rebuildError };
