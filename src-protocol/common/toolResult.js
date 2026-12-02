/**
 * Shared agent tool result envelope.
 *
 * Every exec-style tool exposed by the MCP and ACP servers returns the same
 * shape so an agent can always tell WHAT happened without shell tricks like
 * `; echo RC=$?`:
 *
 *   { ok, exitCode, stdout, stderr, truncated, totalBytes, [error], [code], [hint] }
 *
 * Contract:
 * - `ok` is about EXECUTION, not the process exit code. A command that ran and
 *   exited 7 is `ok: true, exitCode: 7` — nonzero exit is data, not failure.
 * - `ok: false` means the command could not run at all (spawn failure, connect
 *   failure, host-key rejection, timeout). Only then should `isError` be set.
 * - stdout and stderr are kept separate; never concatenated.
 * - Each stream is capped (default 64 KiB, override YAET_MCP_MAX_OUTPUT_BYTES)
 *   so a `cat big.log` can never silently blow the model context.
 */

const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;

function maxOutputBytes() {
  const n = Number(process.env.YAET_MCP_MAX_OUTPUT_BYTES);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_MAX_OUTPUT_BYTES;
}

function capStream(value) {
  const text = value == null ? '' : String(value);
  const totalBytes = Buffer.byteLength(text, 'utf8');
  const cap = maxOutputBytes();
  if (totalBytes <= cap) return { text, truncated: false, totalBytes };

  // Slice by bytes, then drop a possibly split multi-byte trailing char.
  let out = Buffer.from(text, 'utf8').subarray(0, cap).toString('utf8');
  if (out.endsWith('\uFFFD')) out = out.slice(0, -1);
  return { text: out, truncated: true, totalBytes };
}

function buildExecResult(opts = {}) {
  const {
    ok = true,
    exitCode = 0,
    stdout = '',
    stderr = '',
    error = null,
    code = null,
  } = opts;

  const out = capStream(stdout);
  const err = capStream(stderr);
  const truncated = out.truncated || err.truncated;

  const result = {
    ok: Boolean(ok),
    exitCode: exitCode == null ? null : exitCode,
    stdout: out.text,
    stderr: err.text,
    truncated,
    totalBytes: out.totalBytes + err.totalBytes,
  };
  if (error) result.error = String(error);
  if (code) result.code = String(code);
  if (truncated) {
    result.hint = `Output capped at ${maxOutputBytes()} bytes per stream. Narrow the command (grep/tail) or redirect output to a file.`;
  }
  return result;
}

module.exports = { DEFAULT_MAX_OUTPUT_BYTES, maxOutputBytes, buildExecResult };
