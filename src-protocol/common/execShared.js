/**
 * Shared command execution for MCP and ACP (Phase 0 of the agent tooling plan).
 *
 * Both servers previously carried their own copies of `child_process.exec`
 * handling and dropped the process exit code. This module is the single place
 * that runs a command and turns it into the shared result envelope
 * (`toolResult.buildExecResult`), so the two never drift again.
 */
const { exec } = require('child_process');
const { buildExecResult } = require('./toolResult');

/**
 * child_process/exec error semantics:
 * - `error.code` numeric => the process RAN and exited nonzero (data).
 * - anything else (ENOENT, timeout kill) => the command could not complete.
 */
function normalizeLocalError(error) {
  if (!error) return { ok: true, exitCode: 0 };
  if (typeof error.code === 'number') return { ok: true, exitCode: error.code };
  return { ok: false, exitCode: null };
}

async function localExec(command, opts = {}) {
  if (!command) throw new Error('Missing command');
  const { cwd, timeoutSeconds = 30 } = opts;
  const shell = process.platform === 'win32' ? { shell: 'cmd.exe' } : {};

  return new Promise((resolve) => {
    exec(command, {
      ...shell,
      ...(cwd ? { cwd } : {}),
      timeout: Math.max(1, Number(timeoutSeconds) || 30) * 1000,
      maxBuffer: 10 * 1024 * 1024,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      const { ok, exitCode } = normalizeLocalError(error);
      resolve(buildExecResult({
        ok,
        exitCode,
        stdout: stdout || '',
        stderr: stderr || '',
        error: ok ? null : (error && error.message) || 'command failed',
        code: ok ? null : (error && error.code) || null,
      }));
    });
  });
}

/**
 * Wrap an already-constructed SshTerminalSession. Kept decoupled from the
 * connector so MCP/ACP and tests can pass any object with exec/execWithSudo.
 */
async function runSshCommand(session, command, opts = {}) {
  if (!command) throw new Error('Missing command');
  const { timeoutSeconds = 30, sudo = false, sudoPassword = null } = opts;

  try {
    const result = sudo
      ? await session.execWithSudo(command, sudoPassword, timeoutSeconds)
      : await session.exec(command, timeoutSeconds);
    return buildExecResult({
      ok: true,
      exitCode: result.exitCode,
      stdout: result.stdout || '',
      stderr: result.stderr || '',
    });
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
  const { timeoutSeconds = 30, sudoPassword = null, profileLabel = 'provided credentials' } = opts;
  const result = await runSshCommand(session, command, { timeoutSeconds, sudo: true, sudoPassword });
  if (!sudoPassword && result.exitCode !== 0 && isSudoPasswordRequired(result.stderr)) {
    return sudoPasswordMissingResult(result, profileLabel);
  }
  return result;
}

module.exports = { localExec, runSshCommand, runSudoCommand, isSudoPasswordRequired };
