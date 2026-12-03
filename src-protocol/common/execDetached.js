const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildExecResult, maxOutputBytes } = require('./toolResult');
const { getSpillStore } = require('./outputSpill');

const MAX_TRACKED_JOBS = 200;
const MAX_RUNNING_JOBS = 50;
const DEFAULT_RETENTION_MS = 60 * 60 * 1000;

const activeOutputDirs = new Set();
let exitCleanupInstalled = false;

function cleanupOutputDir(outputDir) {
  if (!outputDir) return;
  activeOutputDirs.delete(outputDir);
  try {
    fs.rmSync(outputDir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

function cleanupAllOutputDirs() {
  for (const outputDir of [...activeOutputDirs]) cleanupOutputDir(outputDir);
}

function installExitCleanup() {
  if (exitCleanupInstalled) return;
  exitCleanupInstalled = true;
  process.once('exit', cleanupAllOutputDirs);
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    process.once(signal, () => {
      cleanupAllOutputDirs();
      process.exit(code);
    });
  }
}

function normalizePid(pid) {
  if (pid == null || pid === '') return null;
  const value = Number(pid);
  return Number.isInteger(value) && value > 0 ? value : null;
}

function failResult(code, error, hint = null, extra = {}) {
  const base = buildExecResult({ ok: false, exitCode: null, error, code });
  if (hint) base.hint = hint;
  return { ...base, ...extra };
}

function pruneRegistry(registry, now = Date.now(), opts = {}) {
  const maxTrackedJobs = Number.isInteger(opts.maxTrackedJobs) ? opts.maxTrackedJobs : MAX_TRACKED_JOBS;
  const retentionMs = Number.isInteger(opts.retentionMs) ? opts.retentionMs : DEFAULT_RETENTION_MS;
  let removed = 0;

  for (const [key, entry] of [...registry.entries()]) {
    if (!entry.finished) continue;
    const age = now - (entry.finishedAt || entry.startedAt || now);
    if (age < retentionMs) continue;
    cleanupOutputDir(entry.outputDir);
    registry.delete(key);
    removed++;
  }

  while (registry.size > maxTrackedJobs) {
    const oldestFinished = [...registry.entries()]
      .filter(([, entry]) => entry.finished)
      .sort((a, b) => (a[1].finishedAt || a[1].startedAt || 0) - (b[1].finishedAt || b[1].startedAt || 0))[0];
    if (!oldestFinished) break;
    cleanupOutputDir(oldestFinished[1].outputDir);
    registry.delete(oldestFinished[0]);
    removed++;
  }

  return removed;
}

function countRunning(registry) {
  let running = 0;
  for (const entry of registry.values()) {
    if (!entry.finished) running++;
  }
  return running;
}

function resolveMaxRunningJobs(opts = {}) {
  if (Number.isInteger(opts.maxRunningJobs) && opts.maxRunningJobs >= 0) return opts.maxRunningJobs;
  const fromEnv = Number(process.env.YAET_MCP_EXEC_MAX_RUNNING);
  if (Number.isInteger(fromEnv) && fromEnv > 0) return fromEnv;
  return MAX_RUNNING_JOBS;
}

function statusFor(entry) {
  if (entry.spawnError) return 'failed';
  if (entry.finished) return 'exited';
  if (entry.killRequested) return 'killing';
  return 'running';
}

function publicFields(entry) {
  return {
    pid: entry.pid,
    command: entry.command,
    cwd: entry.cwd,
    status: statusFor(entry),
    exitCode: entry.finished ? entry.exitCode : null,
    signal: entry.finished ? entry.signal : null,
    startedAt: entry.startedAt,
    endedAt: entry.endedAt || null,
    stdoutPath: entry.stdoutPath,
    stderrPath: entry.stderrPath,
  };
}

function decodeChunk(buffer, bytesRead, hasMore) {
  let text = buffer.subarray(0, bytesRead).toString('utf8');
  if (hasMore && text.endsWith('\uFFFD')) text = text.slice(0, -1);
  return text;
}

function fileSize(filePath) {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

function streamPath(entry, stream) {
  return stream === 'stderr' ? entry.stderrPath : entry.stdoutPath;
}

function readStream(entry, stream, offset, limitBytes) {
  const filePath = streamPath(entry, stream);
  const totalBytes = fileSize(filePath);
  const position = Math.max(0, Number(offset) || 0);
  const limit = Math.max(0, Number(limitBytes) || 0);

  if (position >= totalBytes) {
    return {
      content: '',
      bytesRead: 0,
      offset: position,
      nextOffset: position,
      eof: true,
      totalBytes,
    };
  }

  const readLength = Math.min(limit, totalBytes - position);
  if (readLength <= 0) {
    return {
      content: '',
      bytesRead: 0,
      offset: position,
      nextOffset: position,
      eof: position >= totalBytes,
      totalBytes,
    };
  }

  const buffer = Buffer.alloc(readLength);
  const fd = fs.openSync(filePath, 'r');
  try {
    const bytesRead = fs.readSync(fd, buffer, 0, readLength, position);
    const nextOffset = position + bytesRead;
    const hasMore = nextOffset < totalBytes;
    return {
      content: decodeChunk(buffer, bytesRead, hasMore),
      bytesRead,
      offset: position,
      nextOffset,
      eof: !hasMore,
      totalBytes,
    };
  } finally {
    fs.closeSync(fd);
  }
}

function waitForExit(entry, timeoutMs) {
  if (entry.finished) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs));
    entry.exitWaiters.push(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

function signalProcess(entry, signal) {
  if (!entry.child) return false;
  try {
    if (process.platform !== 'win32' && entry.detached) {
      process.kill(-entry.child.pid, signal);
      entry.killedVia = 'process-group';
    } else {
      entry.child.kill(signal);
      entry.killedVia = 'child';
    }
    entry.lastSignal = signal;
    return true;
  } catch (error) {
    if (error && error.code === 'ESRCH') return false;
    throw error;
  }
}

function parseEnv(env) {
  if (env == null) return process.env;
  if (typeof env !== 'object' || Array.isArray(env)) return null;
  const parsed = { ...process.env };
  for (const [key, value] of Object.entries(env)) {
    if (value == null) delete parsed[key];
    else parsed[key] = String(value);
  }
  return parsed;
}

async function detach(args, registry, opts = {}) {
  const command = args.command;
  if (!command || typeof command !== 'string') {
    return failResult('COMMAND_REQUIRED', 'Missing command');
  }

  const cwd = args.cwd ? path.resolve(String(args.cwd)) : process.cwd();
  if (args.cwd) {
    try {
      if (!fs.statSync(cwd).isDirectory()) {
        return failResult('CWD_NOT_DIRECTORY', `cwd is not a directory: ${cwd}`);
      }
    } catch {
      return failResult('CWD_NOT_FOUND', `cwd does not exist: ${cwd}`);
    }
  }

  const env = parseEnv(args.env);
  if (!env) {
    return failResult('ENV_INVALID', 'env must be an object of string values');
  }

  pruneRegistry(registry, Date.now(), opts);

  const running = countRunning(registry);
  const maxRunningJobs = resolveMaxRunningJobs(opts);
  if (running >= maxRunningJobs) {
    return failResult(
      'TOO_MANY_RUNNING',
      `Too many background jobs are still running (limit ${maxRunningJobs})`,
      'Wait for a job to exit or stop one with exec_kill, then retry.',
      { maxRunningJobs, running },
    );
  }

  let outputDir = null;
  let stdoutFd = null;
  let stderrFd = null;
  try {
    outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-mcp-exec-'));
    activeOutputDirs.add(outputDir);
    installExitCleanup();
    const stdoutPath = path.join(outputDir, 'stdout.log');
    const stderrPath = path.join(outputDir, 'stderr.log');
    stdoutFd = fs.openSync(stdoutPath, 'a');
    stderrFd = fs.openSync(stderrPath, 'a');

    const child = spawn(command, {
      cwd,
      env,
      shell: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', stdoutFd, stderrFd],
      windowsHide: true,
    });

    const entry = {
      pid: child.pid,
      child,
      command,
      cwd,
      env,
      detached: process.platform !== 'win32',
      outputDir,
      stdoutPath,
      stderrPath,
      startedAt: Date.now(),
      endedAt: null,
      finishedAt: null,
      finished: false,
      killRequested: false,
      spawnError: null,
      exitCode: null,
      signal: null,
      lastSignal: null,
      killedVia: null,
      exitWaiters: [],
    };

    child.on('error', (error) => {
      entry.spawnError = (error && error.message) || String(error);
      entry.exitCode = null;
      entry.signal = null;
      entry.endedAt = Date.now();
      entry.finishedAt = entry.endedAt;
      entry.finished = true;
      for (const waiter of entry.exitWaiters.splice(0)) waiter();
    });

    child.on('close', (exitCode, signal) => {
      entry.exitCode = exitCode;
      entry.signal = signal;
      entry.endedAt = Date.now();
      entry.finishedAt = entry.endedAt;
      entry.finished = true;
      for (const waiter of entry.exitWaiters.splice(0)) waiter();
    });

    registry.set(String(child.pid), entry);

    return {
      ...buildExecResult({ ok: true, exitCode: null, stdout: '', stderr: '' }),
      ...publicFields(entry),
      hint: 'Use exec_read({pid}) to stream output and exec_kill({pid}) to stop it. Only pids returned by this MCP server can be killed.',
    };
  } catch (error) {
    cleanupOutputDir(outputDir);
    return failResult(
      'SPAWN_FAILED',
      (error && error.message) || String(error),
      'Command could not be detached.',
    );
  } finally {
    if (stdoutFd != null) {
      try { fs.closeSync(stdoutFd); } catch { /* already inherited by child */ }
    }
    if (stderrFd != null) {
      try { fs.closeSync(stderrFd); } catch { /* already inherited by child */ }
    }
  }
}

async function read(args, registry) {
  const pid = normalizePid(args.pid);
  if (!pid) return failResult('PID_REQUIRED', 'pid is required');

  const entry = registry.get(String(pid));
  if (!entry) {
    return failResult(
      'PID_NOT_TRACKED',
      `pid ${pid} was not spawned by this MCP server`,
      'exec_read can only read processes started by exec_detach.',
      { pid },
    );
  }

  const stream = String(args.stream || 'stdout').toLowerCase();
  if (stream !== 'stdout' && stream !== 'stderr') {
    return failResult('STREAM_INVALID', 'stream must be stdout or stderr', null, {
      pid,
      allowed: ['stdout', 'stderr'],
    });
  }

  const cap = maxOutputBytes();
  const offset = args.offset == null ? 0 : Number(args.offset);
  const requestedLimit = args.limitBytes == null ? cap : Number(args.limitBytes);
  if (!Number.isInteger(offset) || offset < 0) {
    return failResult('OFFSET_INVALID', 'offset must be a non-negative integer', null, { pid });
  }
  if (!Number.isInteger(requestedLimit) || requestedLimit < 0) {
    return failResult('LIMIT_INVALID', 'limitBytes must be a non-negative integer', null, { pid });
  }

  const limit = Math.min(requestedLimit, cap);
  let read = null;
  try {
    read = readStream(entry, stream, offset, limit);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      read = { content: '', bytesRead: 0, offset, nextOffset: offset, eof: true, totalBytes: 0 };
    } else {
      return failResult('READ_FAILED', (error && error.message) || String(error), null, { pid });
    }
  }

  const stdout = stream === 'stdout' ? read.content : '';
  const stderr = stream === 'stderr' ? read.content : '';
  const result = buildExecResult({
    ok: true,
    exitCode: entry.finished ? entry.exitCode : null,
    stdout,
    stderr,
  });

  return {
    ...result,
    pid,
    status: statusFor(entry),
    stream,
    offset: read.offset,
    nextOffset: read.nextOffset,
    eof: read.eof,
    truncated: !read.eof,
    totalBytes: read.totalBytes,
    stdoutBytes: fileSize(entry.stdoutPath),
    stderrBytes: fileSize(entry.stderrPath),
    exitCode: entry.finished ? entry.exitCode : null,
    hint: read.eof ? undefined : `Continue with exec_read({pid:${pid}, stream:"${stream}", offset:${read.nextOffset}}).`,
  };
}

async function kill(args, registry) {
  const pid = normalizePid(args.pid);
  if (!pid) return failResult('PID_REQUIRED', 'pid is required');

  const entry = registry.get(String(pid));
  if (!entry) {
    return failResult(
      'PID_NOT_TRACKED',
      `pid ${pid} was not spawned by this MCP server`,
      'exec_kill only accepts pids returned by exec_detach.',
      { pid },
    );
  }

  if (entry.finished) {
    return {
      ...buildExecResult({ ok: true, exitCode: entry.exitCode, stdout: '', stderr: '' }),
      pid,
      status: 'exited',
      exitCode: entry.exitCode,
      signal: entry.signal,
      killed: false,
      hint: 'Process already exited.',
    };
  }

  const timeoutMs = Math.max(0, Math.floor((Number(args.timeoutSeconds) || 3) * 1000));
  entry.killRequested = true;

  try {
    const sentTerm = signalProcess(entry, 'SIGTERM');
    if (!sentTerm) {
      return {
        ...buildExecResult({ ok: true, exitCode: entry.exitCode, stdout: '', stderr: '' }),
        pid,
        status: statusFor(entry),
        exitCode: entry.exitCode,
        signal: entry.signal || 'SIGTERM',
        killed: true,
        hint: 'Process was already gone.',
      };
    }
  } catch (error) {
    return failResult('KILL_FAILED', (error && error.message) || String(error), null, { pid });
  }

  let exited = await waitForExit(entry, timeoutMs);
  let usedSignal = 'SIGTERM';

  if (!exited) {
    usedSignal = 'SIGKILL';
    try {
      const sentKill = signalProcess(entry, 'SIGKILL');
      if (sentKill) {
        exited = await waitForExit(entry, Math.max(200, Math.min(1000, timeoutMs)));
      } else {
        exited = true;
      }
    } catch (error) {
      return failResult('KILL_FAILED', (error && error.message) || String(error), null, { pid });
    }
  }

  const status = statusFor(entry);
  return {
    ...buildExecResult({ ok: true, exitCode: entry.exitCode, stdout: '', stderr: '' }),
    pid,
    status,
    exitCode: entry.exitCode,
    signal: usedSignal,
    killedVia: entry.killedVia,
    killed: exited && status === 'exited',
    hint: exited && status === 'exited'
      ? `Process exited after ${usedSignal}.`
      : `Process received ${usedSignal} but has not exited yet. Use exec_read({pid:${pid}}) to poll status.`,
  };
}

function createExecTools(opts = {}) {
  const registry = opts.registry || new Map();
  const pruneOpts = {
    maxTrackedJobs: opts.maxTrackedJobs,
    maxRunningJobs: opts.maxRunningJobs,
    retentionMs: opts.retentionMs,
  };

  return [
    {
      name: 'exec_detach',
      description: 'Start a local command in the background and return its tracked pid. Use exec_read and exec_kill with the pid. Only this MCP server can kill the returned pid.',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Command to run with the local shell' },
          cwd: { type: 'string', description: 'Working directory for the command' },
          env: { type: 'object', additionalProperties: { type: 'string' }, description: 'Optional environment variables added to the local process environment' },
        },
        required: ['command'],
        additionalProperties: false,
      },
      handler: async (args) => detach(args, registry, pruneOpts),
    },
    {
      name: 'exec_read',
      description: 'Page through captured output. Two modes: pass `pid` from exec_detach to read a background job, or pass `outputId` from an ssh_execute/ssh_sudo_execute/local_execute result with capture:"disk" to read a spilled foreground command output. Both support stream/offset/limitBytes paging.',
      inputSchema: {
        type: 'object',
        properties: {
          pid: { type: 'integer', description: 'pid returned by exec_detach (omit when using outputId)' },
          outputId: { type: 'string', description: 'outputId returned by a capture:"disk" exec result (omit when using pid)' },
          stream: { type: 'string', enum: ['stdout', 'stderr'], description: 'Stream to read (default: stdout)', default: 'stdout' },
          offset: { type: 'integer', description: 'Byte offset to start reading from (default: 0)', default: 0 },
          limitBytes: { type: 'integer', description: 'Maximum bytes to return (default 64 KiB)' },
        },
        required: [],
        additionalProperties: false,
      },
      handler: async (args) => {
        if (args && args.outputId) {
          const store = getSpillStore();
          return store.read({
            outputId: args.outputId,
            stream: args.stream,
            offset: args.offset,
            limitBytes: args.limitBytes,
          });
        }
        if (!args || args.pid == null) {
          return failResult('READ_TARGET_REQUIRED', 'Provide either pid or outputId', 'Use pid from exec_detach, or outputId from a capture:"disk" exec result.');
        }
        return read(args, registry);
      },
    },
    {
      name: 'exec_kill',
      description: 'Terminate a local pid returned by exec_detach. It refuses arbitrary pids that this MCP server did not spawn.',
      inputSchema: {
        type: 'object',
        properties: {
          pid: { type: 'integer', description: 'pid returned by exec_detach' },
          timeoutSeconds: { type: 'number', description: 'Seconds to wait for SIGTERM before escalating to SIGKILL (default: 3)', default: 3 },
        },
        required: ['pid'],
        additionalProperties: false,
      },
      handler: async (args) => kill(args, registry),
    },
  ];
}

module.exports = {
  createExecTools,
  _private: { cleanupAllOutputDirs, activeOutputDirs, MAX_RUNNING_JOBS },
};
