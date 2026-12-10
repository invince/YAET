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
    return {
      __err: {
        name: value.name,
        message: value.message,
        code: value.code,
        stack: value.stack,
      },
    };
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

module.exports = { VERSION, encode, decode };
