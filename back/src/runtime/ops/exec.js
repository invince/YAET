/**
 * Execution ops — the single business layer for running commands.
 * Tools, IPC and CLI call these instead of re-implementing capture/spill/timeout
 * or custom-process lifecycle.
 */
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const { localExec, runSshCommand, runSudoCommand } = require('../exec/execShared');
const { maxOutputBytes } = require('../exec/toolResult');
const { getSpillStore } = require('../exec/outputSpill');

function spillFor(capture) {
  return capture === 'disk' ? getSpillStore().open() : null;
}

async function execLocal(command, { cwd, timeoutSeconds, capture } = {}) {
  if (!command) throw new Error('Missing command');
  return localExec(command, {
    cwd,
    timeoutSeconds,
    maxOutputBytes: maxOutputBytes(),
    spill: spillFor(capture),
  });
}

async function execSsh(session, command, { timeoutSeconds, capture } = {}) {
  if (!command) throw new Error('Missing command');
  return runSshCommand(session, command, {
    timeoutSeconds,
    maxOutputBytes: maxOutputBytes(),
    spill: spillFor(capture),
  });
}

async function execSshSudo(session, command, {
  timeoutSeconds,
  capture,
  sudoPassword,
  profileLabel,
} = {}) {
  if (!command) throw new Error('Missing command');
  return runSudoCommand(session, command, {
    timeoutSeconds,
    sudoPassword: sudoPassword || null,
    profileLabel,
    maxOutputBytes: maxOutputBytes(),
    spill: spillFor(capture),
  });
}

// ── Custom command processes (IPC "custom profile" tabs) ──────────────────

const DEFAULT_CUSTOM_TIMEOUT_MS = 5 * 60 * 1000;

function extractProgramName(command) {
  const trimmed = String(command || '').trim();
  if (!trimmed) return null;

  const quotedMatch = trimmed.match(/^["']([^"']+)["']/);
  if (quotedMatch) return quotedMatch[1];

  const spaceIdx = trimmed.search(/\s/);
  return spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
}

function validateExecutable(programPath) {
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      fs.access(programPath, fs.constants.F_OK, (err) => resolve(!err));
      return;
    }
    fs.access(programPath, fs.constants.X_OK, (err) => {
      if (!err) return resolve(true);
      fs.access(programPath, fs.constants.F_OK, (err2) => resolve(!err2));
    });
  });
}

function resolveViaPath(command) {
  const pathDirs = (process.env.PATH || '').split(path.delimiter);
  for (const dir of pathDirs) {
    const full = path.join(dir, command);
    if (fs.existsSync(full)) return full;
  }
  return null;
}

function createCustomProcessOps({ log, timeoutMs = DEFAULT_CUSTOM_TIMEOUT_MS } = {}) {
  const active = new Map();

  function close(sessionKey) {
    const entry = active.get(sessionKey);
    if (!entry) return;
    clearTimeout(entry.timer);
    active.delete(sessionKey);
    if (entry.child && !entry.child.killed) {
      entry.child.kill('SIGTERM');
      setTimeout(() => {
        if (entry.child && !entry.child.killed) entry.child.kill('SIGKILL');
      }, 3000);
    }
  }

  async function open(command) {
    if (!command || !command.trim()) throw new Error('Empty command');
    const program = extractProgramName(command);
    if (!program) throw new Error('Could not parse program from command');

    const valid = path.isAbsolute(program)
      ? await validateExecutable(program)
      : !!resolveViaPath(program);
    if (!valid) throw new Error(`Executable not found or not accessible: ${program}`);

    log.info(`Launching custom command: ${program}`);
    const child = spawn(command, {
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: true,
      detached: false,
    });

    const sessionKey = `custom_${Date.now()}_${child.pid}`;
    const timer = setTimeout(() => {
      log.warn(`Custom session ${sessionKey} timed out after ${timeoutMs / 1000}s`);
      close(sessionKey);
    }, timeoutMs);
    active.set(sessionKey, { child, timer });

    child.stdout.on('data', (data) => log.log(`custom profile Output: ${data.toString()}`));
    child.stderr.on('data', (data) => log.error(`custom profile Error: ${data.toString()}`));
    child.on('error', (error) => {
      log.error(`Error launching custom profile: ${error.message}`);
      close(sessionKey);
    });
    child.on('close', (code) => {
      log.info(`Custom session ${sessionKey} exited with code ${code}`);
      close(sessionKey);
    });

    return sessionKey;
  }

  function closeAll() {
    for (const key of [...active.keys()]) close(key);
  }

  return { open, close, closeAll };
}

module.exports = {
  execLocal,
  execSsh,
  execSshSudo,
  createCustomProcessOps,
  extractProgramName,
  validateExecutable,
  resolveViaPath,
};
