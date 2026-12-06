/**
 * Audit coverage for the headless CLI (`adapter/cli`).
 *
 * The CLI is the second human entry point that bypasses the agent policy:
 * `masterkey set`, `known-hosts pin`, `upgrade`, `cloud download` all mutate
 * real state on a machine nobody is watching. They are wrapped here so every
 * subcommand writes an ingress entry before it runs and a result entry when it
 * returns or throws — same shape as IPC and the agent trail, `caller: 'cli'`.
 *
 * The wrapper delegates to `humanExecution.run()`; verb/effect (and therefore
 * privilege fail-closed) come from the entry table in `runtime/policy/action.js`,
 * not from a list in this file.
 *
 * `mcp` / `acp` are servers, not one-shot commands: their tool calls are
 * audited per request by the policy layer, so they are not wrapped.
 */
const { recordResult } = require('./auditLog');
const { humanExecution, createContext } = require('../execution');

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
    const record = inflight;
    if (!record || record.settled) return;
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
  const tool = `cli:${name}`;
  const context = createContext({
    source: 'cli',
    actor: { kind: 'user' },
    toolName: tool,
  });
  context.args = auditArgs(argv);

  installExitHook();
  const record = { requestId: context.requestId, tool, startedAt: clock(), settled: false };
  inflight = record;

  try {
    let returned;
    await humanExecution.run({
      action: { tool },
      context,
      execute: async () => {
        returned = await fn();
        // CLI commands resolve to a numeric exit code; the shared runner only
        // reads `exitCode` off an object, so adapt for the audit record while
        // still returning the caller's original value.
        return typeof returned === 'number' ? { exitCode: returned } : returned;
      },
    });
    record.settled = true;
    if (inflight === record) inflight = null;
    return returned;
  } catch (error) {
    record.settled = true;
    if (inflight === record) inflight = null;
    // Preserve the CLI's documented config-error exit code; the shared runner
    // only knows the audit failure itself.
    if (error && error.code === 'AUDIT_UNAVAILABLE' && error.exitCode == null) {
      error.exitCode = 78; // EX_CONFIG
    }
    throw error;
  }
}

module.exports = { runAuditedCommand };
