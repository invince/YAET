/**
 * Shared command execution for MCP and ACP (Phase 0 of the agent tooling plan).
 *
 * Both servers previously carried their own copies of `child_process.exec`
 * handling and dropped the process exit code. This module is the single place
 * that runs a command and turns it into the shared result envelope
 * (`toolResult.buildExecResult`), so the two never drift again.
 *
 * Output is captured with `createStreamCapture`, which keeps at most
 * `maxOutputBytes` per stream in memory while still counting every byte. That
 * is what makes `yes` / `cat big.log` safe: nothing is buffered past the cap and
 * there is no `maxBuffer` cliff that turns a big-but-successful command into an
 * error.
 */
const { spawn } = require('child_process');
const { buildExecResult, maxOutputBytes } = require('./toolResult');
const { createStreamCapture } = require('./outputCapture');

const DEFAULT_TIMEOUT_SECONDS = 30;
const KILL_GRACE_MS = 3000;

function timeoutMsOf(value) {
  return Math.max(1, Number(value) || DEFAULT_TIMEOUT_SECONDS) * 1000;
}

function captureLimit(opts = {}) {
  return opts.maxOutputBytes === undefined ? maxOutputBytes() : opts.maxOutputBytes;
}

/** Format a timeout/capture-kill notice the same way the SSH paths do. */
function timeoutMessage(seconds) {
  return `Command timed out after ${seconds}s and was terminated`;
}

/**
 * Finalize a disk-spill handle and turn it into envelope fields.
 *
 * `outputId` is what `exec_read({ outputId, ... })` needs to page the full
 * output back; nothing here changes the in-memory `stdout`/`stderr` caps.
 */
async function spillEnvelope(spill) {
  if (!spill) return {};
  try {
    const meta = await spill.finalize();
    return {
      outputId: meta.outputId,
      spillBytes: meta.fileBytes,
      ...(meta.quotaExceeded ? { spillQuotaExceeded: true } : {}),
      ...(meta.writeError ? { spillWriteError: true } : {}),
      hint: `Full output was spilled to disk (${meta.fileBytes} bytes). Page it with exec_read({ outputId: "${meta.outputId}", offset, limitBytes }).`,
    };
  } catch (error) {
    return { spillError: (error && error.message) || String(error) };
  }
}

/**
 * Run a local command through the shell with bounded capture.
 *
 * Exit-code contract (unchanged from the old child_process.exec version):
 * - the process ran and exited N  -> ok:true,  exitCode:N
 * - it could not run / timed out  -> ok:false, exitCode:null
 *
 * Unlike `exec`, a command that writes 20 MB is not an error: the first
 * `maxOutputBytes` are returned with `truncated:true` and the real total.
 */
async function localExec(command, opts = {}) {
  if (!command) throw new Error('Missing command');
  const { cwd, timeoutSeconds = DEFAULT_TIMEOUT_SECONDS } = opts;
  const cap = captureLimit(opts);
  const shell = process.platform === 'win32' ? 'cmd.exe' : true;

  const spill = opts.spill || null;

  return new Promise((resolve) => {
    const capture = {
      stdout: createStreamCapture({ maxBytes: cap, sink: spill ? spill.sinks.stdout : null }),
      stderr: createStreamCapture({ maxBytes: cap, sink: spill ? spill.sinks.stderr : null }),
    };

    // Own process group: `sh -c "cmd; sleep 30"` means a plain SIGTERM to sh
    // leaves the grandchildren holding the pipes open, so the timeout envelope
    // would only arrive after they finish. Killing the group fixes that.
    const child = spawn(command, {
      shell,
      cwd: cwd || undefined,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });

    const killTree = (signal) => {
      if (!child.pid) return;
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        try { child.kill(signal); } catch { /* already gone */ }
      }
    };

    let settled = false;
    let timedOut = false;
    let timer = null;
    let killTimer = null;

    const finish = async (extra) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      const out = await capture.stdout.finish();
      const err = await capture.stderr.finish();
      const envelope = buildExecResult({
        stdout: out.text,
        stderr: err.text,
        stdoutMeta: out,
        stderrMeta: err,
        ...extra,
      });
      resolve(Object.assign(envelope, await spillEnvelope(spill)));
    };

    timer = setTimeout(() => {
      timedOut = true;
      killTree('SIGTERM');
      killTimer = setTimeout(() => killTree('SIGKILL'), KILL_GRACE_MS);
      if (typeof killTimer.unref === 'function') killTimer.unref();
      // Do not wait for 'close': a killed shell can leave a grandchild holding
      // the pipes, which would stall the call for that child's full lifetime.
      try { child.stdout.destroy(); } catch { /* ignore */ }
      try { child.stderr.destroy(); } catch { /* ignore */ }
      finish({
        ok: false,
        exitCode: null,
        error: timeoutMessage(timeoutSeconds),
        code: 'TIMEOUT',
        hint: 'Partial output up to the moment of the kill is included. Raise timeoutSeconds for long commands, or use exec_detach for background work.',
      });
    }, timeoutMsOf(timeoutSeconds));
    if (typeof timer.unref === 'function') timer.unref();

    // Keep draining both streams even after the cap is reached: pausing here
    // would back-pressure the child and can wedge the process.
    child.stdout.on('data', (data) => capture.stdout.push(data));
    child.stderr.on('data', (data) => capture.stderr.push(data));

    child.on('error', (error) => {
      finish({
        ok: false,
        exitCode: null,
        error: (error && error.message) || 'command failed',
        code: (error && error.code) || null,
      });
    });

    child.on('close', (code, signal) => {
      if (timedOut) return; // the timeout branch already resolved
      finish({ ok: true, exitCode: typeof code === 'number' ? code : null, signal: signal || null });
    });
  });
}

/**
 * Wrap an already-constructed SshTerminalSession. Kept decoupled from the
 * connector so MCP/ACP and tests can pass any object with exec/execWithSudo.
 */
async function runSshCommand(session, command, opts = {}) {
  if (!command) throw new Error('Missing command');
  const {
    timeoutSeconds = DEFAULT_TIMEOUT_SECONDS,
    sudo = false,
    sudoPassword = null,
    maxOutputBytes: cap,
    spill = null,
  } = opts;
  const sessionOpts = {
    maxOutputBytes: captureLimit({ maxOutputBytes: cap }),
    ...(spill ? { spill: spill.sinks } : {}),
  };

  try {
    const result = sudo
      ? await session.execWithSudo(command, sudoPassword, timeoutSeconds, sessionOpts)
      : await session.exec(command, timeoutSeconds, sessionOpts);
    const envelope = buildExecResult({
      ok: true,
      exitCode: result.exitCode,
      stdout: result.stdout || '',
      stderr: result.stderr || '',
      stdoutMeta: result.stdoutMeta,
      stderrMeta: result.stderrMeta,
    });
    return Object.assign(envelope, await spillEnvelope(spill));
  } catch (error) {
    return buildExecResult({
      ok: false,
      exitCode: null,
      stdout: (error && error.stdout) || '',
      stderr: (error && error.stderr) || (error && error.message) || String(error),
      error: (error && error.message) || String(error),
      code: (error && error.code) || null,
    });
  }
}

const SUDO_PASSWORD_REQUIRED = /sudo:.*(?:password|tty|terminal|askpass)/i;

function isSudoPasswordRequired(stderr) {
  return SUDO_PASSWORD_REQUIRED.test(String(stderr || ''));
}

function sudoPasswordMissingResult(result, profileLabel = 'provided credentials') {
  const message = `Profile '${profileLabel}' has no stored password for sudo`;
  return {
    ...result,
    ok: false,
    code: 'SUDO_PASSWORD_MISSING',
    error: message,
    hint: 'NOPASSWD sudo works without a stored password. Otherwise configure the YAET profile with a login password that is also valid for sudo.',
  };
}

async function runSudoCommand(session, command, opts = {}) {
  const {
    timeoutSeconds = DEFAULT_TIMEOUT_SECONDS,
    sudoPassword = null,
    profileLabel = 'provided credentials',
    maxOutputBytes: cap,
    spill = null,
  } = opts;
  const result = await runSshCommand(session, command, {
    timeoutSeconds,
    sudo: true,
    sudoPassword,
    maxOutputBytes: cap,
    spill,
  });
  if (!sudoPassword && result.exitCode !== 0 && isSudoPasswordRequired(result.stderr)) {
    return sudoPasswordMissingResult(result, profileLabel);
  }
  return result;
}

module.exports = {
  localExec,
  runSshCommand,
  runSudoCommand,
  isSudoPasswordRequired,
  timeoutMessage,
  captureLimit,
  spillEnvelope,
};
