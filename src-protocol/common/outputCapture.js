/**
 * Bounded stream capture for command output.
 *
 * Keeps at most `maxBytes` per stream in memory, while still counting every
 * byte that arrives. This is the execution-layer counterpart to
 * `toolResult.capStream`, which can only trim a string that has already been
 * fully buffered.
 *
 * `maxBytes` omitted/Infinity preserves the legacy "keep everything" behaviour
 * used by GUI/terminal callers. MCP/ACP pass the agent output cap explicitly.
 *
 * Optional `sink` (a Writable) receives EVERY byte, including the part past the
 * cap. That is how `capture: "disk"` spills a huge command's full output to a
 * file while memory stays bounded — see `outputSpill.js`.
 */

function normalizeMaxBytes(value) {
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : Infinity;
}

function toBuffer(chunk) {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) return Buffer.from(chunk);
  return Buffer.from(String(chunk), 'utf8');
}

/**
 * @param {number|object} options  maxBytes, or { maxBytes, sink }
 */
function createStreamCapture(options) {
  const opts = typeof options === 'number' || options == null ? { maxBytes: options } : options;
  const cap = normalizeMaxBytes(opts.maxBytes);
  const sink = opts.sink || null;
  const chunks = [];
  let keptBytes = 0;
  let totalBytes = 0;
  let result = null;
  let sinkClosed = false;

  function closeSink() {
    if (!sink || sinkClosed) return Promise.resolve();
    sinkClosed = true;
    return new Promise((resolve) => {
      let settled = false;
      const done = () => { if (!settled) { settled = true; resolve(); } };
      try {
        sink.once('error', done);
        sink.once('finish', done);
        sink.once('close', done);
        sink.end(done);
      } catch {
        done();
      }
    });
  }

  return {
    /** Bytes kept in memory before truncation (Infinity = everything). */
    get cap() {
      return cap;
    },

    push(chunk) {
      if (result) return;
      const buffer = toBuffer(chunk);
      totalBytes += buffer.length;
      if (sink && buffer.length > 0) {
        try {
          sink.write(buffer);
        } catch {
          /* a broken spill file must not break command execution */
        }
      }
      if (buffer.length === 0 || keptBytes >= cap) return;
      const take = Math.min(buffer.length, cap - keptBytes);
      chunks.push(buffer.subarray(0, take));
      keptBytes += take;
    },

    result() {
      if (result) return result;
      let text = Buffer.concat(chunks, keptBytes).toString('utf8');
      const truncated = totalBytes > cap;
      if (truncated && text.endsWith('\uFFFD')) text = text.slice(0, -1);
      result = { text, truncated, totalBytes };
      return result;
    },

    /** Flush/close the spill sink (no-op without one). Always safe to await. */
    async finish() {
      const meta = this.result();
      await closeSink();
      return meta;
    },
  };
}

module.exports = { createStreamCapture };
