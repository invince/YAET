/**
 * Audit coverage for the headless CLI (`adapter/cli`).
 *
 * The CLI is the second human entry point that bypasses the agent policy:
 * `masterkey set`, `known-hosts pin`, `upgrade`, `cloud download` all mutate
 * real state on a machine nobody is watching. They are wrapped here so every
 * subcommand writes an ingress entry before it runs and a result entry when it
 * returns or throws — same shape as IPC and the agent trail, `caller: 'cli'`.
 *
 * `mcp` / `acp` are servers, not one-shot commands: their tool calls are
 * audited per request by the policy layer, so they are not wrapped.
 */
const { newRequestId, recordIngress, recordResult } = require('./auditLog');

// Commands that change keys or the trust store: refuse to run when the audit
// entry cannot be written.
const PRIVILEGE_COMMANDS = new Set(['masterkey', 'known-hosts']);

// Some subcommands call process.exit() themselves (doctor does, on the first
// failed check). Without this hook the trail would end with an ingress and no
// result, which is the signature we use for "the process was killed" — a
// false alarm. One exit hook closes the open record with the real exit code.
let inflight = null;
let exitHookInstalled = false;

function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on('exit', (code) => {
    if (!inflight) return;
    const record = inflight;
    inflight = null;
    recordResult({
      requestId: record.requestId,
      caller: 'cli',
      tool: record.tool,
      ok: code === 0,
      exitCode: code,
      errorCode: code === 0 ? undefined : `EXIT_${code}`,
      durationMs: Date.now() - record.startedAt,
    });
  });
}

function auditArgs(argv) {
  if (argv == null) return null;
  if (!Array.isArray(argv)) return argv;
  return argv.map((a) => (a === undefined ? null : a));
}

/**
 * Run one CLI subcommand with audit coverage.
 *
 * `fn` resolves to the process exit code (number) or any value; the exit code
 * is recorded when it is a number. Errors are recorded then re-thrown so the
 * caller keeps its own error formatting.
 */
async function runAuditedCommand(name, argv, fn, { clock = () => Date.now() } = {}) {
  const requestId = newRequestId();
  const tool = `cli:${name}`;
  const startedAt = clock();

  const ingressOk = recordIngress({
    requestId,
    caller: 'cli',
    tool,
    args: auditArgs(argv),
    target: 'local',
  });

  if (!ingressOk && PRIVILEGE_COMMANDS.has(name)) {
    const error = new Error(`refusing to run '${name}': the audit log could not be written`);
    error.code = 'AUDIT_UNAVAILABLE';
    error.exitCode = 78; // EX_CONFIG
    throw error;
  }

  installExitHook();
  inflight = { requestId, tool, startedAt };

  try {
    const result = await fn();
    inflight = null;
    recordResult({
      requestId,
      caller: 'cli',
      tool,
      ok: true,
      exitCode: typeof result === 'number' ? result : null,
      durationMs: clock() - startedAt,
    });
    return result;
  } catch (error) {
    inflight = null;
    recordResult({
      requestId,
      caller: 'cli',
      tool,
      ok: false,
      exitCode: error && typeof error.exitCode === 'number' ? error.exitCode : null,
      errorCode: (error && (error.code || error.name)) || 'ERROR',
      durationMs: clock() - startedAt,
    });
    throw error;
  }
}

module.exports = { runAuditedCommand, PRIVILEGE_COMMANDS };
