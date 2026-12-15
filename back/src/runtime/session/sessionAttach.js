const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { resolveAgentProfileConfig, assertProfileConnectionArgs } = require('../credentials/credentialResolver');
const { resolveMasterKey } = require('../credentials/masterKey');
const { Logger } = require('../platform/logger');
const { buildExecResult, maxOutputBytes } = require('../exec/toolResult');

const DEFAULT_ROWS = 24;
const DEFAULT_COLS = 80;
const DEFAULT_ATTACH_WAIT_MS = 1000;
const DEFAULT_SEND_WAIT_MS = 1000;
const DEFAULT_READ_WAIT_MS = 0;
const DEFAULT_IDLE_MS = 400;
const MAX_TRACKED_SESSIONS = 50;
const CLOSED_RETENTION_MS = 60 * 60 * 1000;
const DEFAULT_MAX_BUFFER_BYTES = 1024 * 1024;
const POLL_INTERVAL_MS = 50;

function newSessionId(type) {
  return `${type}-${Date.now().toString(36)}-${crypto.randomBytes(8).toString('hex')}`;
}

function positiveInt(value, fallback, max = 4096) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.max(1, Math.floor(n)), max);
}

function parseWaitMs(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(Math.max(0, n), 300) * 1000;
}

function parseIdleMs(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(Math.max(0, Math.floor(n)), 10000);
}

function maxSessionBufferBytes() {
  const n = Number(process.env.YAET_MCP_SESSION_MAX_BUFFER_BYTES);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_MAX_BUFFER_BYTES;
}

function isSessionAlive(session) {
  if (!session) return false;
  try {
    if (typeof session.isAlive === 'function') return !!session.isAlive();
    if (typeof session.isConnected === 'function') return !!session.isConnected();
  } catch {
    return false;
  }
  if (session._connected !== undefined) return !!session._connected;
  return true;
}

function isEntryAlive(entry) {
  if (!entry || entry.closed) return false;
  if (entry.session && entry.session.stream && entry.session.stream.destroyed) return false;
  return isSessionAlive(entry.session);
}

function failSessionResult(code, error, hint = null, extra = {}) {
  const result = buildExecResult({ ok: false, exitCode: null, error, code });
  if (hint) result.hint = hint;
  return { ...result, ...extra };
}

function classifySessionError(err, extra = {}) {
  const message = err && err.message ? String(err.message) : String(err);
  let code = err && err.code ? String(err.code).toUpperCase() : null;
  if (!code) {
    if (/host key.*(changed|man-in-the-middle)|has changed/i.test(message)) code = 'HOST_KEY_CHANGED';
    else if (/host key|known_hosts/i.test(message)) code = 'HOST_KEY_UNKNOWN';
    else if (/Failed to start shell|node-pty|pty\.spawn/i.test(message)) code = 'LOCAL_TERMINAL_FAILED';
    else if (/authentication|All configured authentication/i.test(message)) code = 'AUTHENTICATION_FAILED';
    else if (/master key/i.test(message)) code = 'MASTER_KEY_UNAVAILABLE';
    else if (/profile.*not found|Secret not found|No username resolved/i.test(message)) code = 'PROFILE_NOT_FOUND';
    else if (/timed out/i.test(message)) code = 'CONNECT_TIMEOUT';
    else code = 'SESSION_ATTACH_FAILED';
  }

  let hint = null;
  if (code === 'HOST_KEY_UNKNOWN' || code === 'HOST_KEY_CHANGED') {
    hint = 'Pin or approve the SSH host key via yaet_known_hosts before attaching.';
  } else if (code === 'LOCAL_TERMINAL_FAILED') {
    hint = 'Check terminalExec/cwd and node-pty availability on the MCP host.';
  } else if (code === 'AUTHENTICATION_FAILED') {
    hint = 'Check YAET profile credentials, secret, or manual SSH password/privateKey.';
  } else if (code === 'MASTER_KEY_UNAVAILABLE') {
    hint = 'Configure the YAET master key before resolving profiles in headless MCP.';
  } else if (code === 'PROFILE_NOT_FOUND') {
    hint = 'Call yaet_profiles first and use the returned profileId.';
  } else if (code === 'CONNECT_TIMEOUT') {
    hint = 'Increase waitSeconds or verify the SSH endpoint is reachable.';
  } else if (code === 'SSH_RUNTIME_UNAVAILABLE') {
    hint = 'SSH terminal runtime is unavailable in this process.';
  } else {
    hint = 'Check target, network, and shell availability.';
  }

  return failSessionResult(code, message, hint, extra);
}

function appendOutput(entry, data) {
  const text = data == null ? '' : String(data);
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length === 0) return;
  entry.chunks.push(bytes);
  entry.bufferBytes += bytes.length;
  entry.outputBytes += bytes.length;
  entry.lastOutputAt = Date.now();

  let overflow = entry.bufferBytes - entry.maxBufferBytes;
  while (overflow > 0 && entry.chunks.length > 0) {
    const first = entry.chunks[0];
    if (first.length <= overflow) {
      entry.chunks.shift();
      entry.baseOffset += first.length;
      entry.bufferBytes -= first.length;
      entry.droppedBytes += first.length;
      overflow -= first.length;
    } else {
      entry.chunks[0] = first.subarray(overflow);
      entry.baseOffset += overflow;
      entry.bufferBytes -= overflow;
      entry.droppedBytes += overflow;
      overflow = 0;
    }
  }
}

function readOutput(entry, offset, limitBytes) {
  const requested = Math.max(0, Number(offset) || 0);
  const cap = maxOutputBytes();
  const limit = Math.max(0, Number(limitBytes) || cap);
  const start = Math.max(entry.baseOffset, Math.min(requested, entry.outputBytes));
  const relative = start - entry.baseOffset;
  const combined = Buffer.concat(entry.chunks);
  const slice = relative <= combined.length ? combined.subarray(relative) : Buffer.alloc(0);
  const take = Math.min(limit, slice.length);
  let text = slice.subarray(0, take).toString('utf8');
  const truncated = slice.length > take;
  if (truncated && text.endsWith('\uFFFD')) text = text.slice(0, -1);
  const returnedBytes = Buffer.byteLength(text, 'utf8');

  return {
    stdout: text,
    stderr: '',
    offset: start,
    nextOffset: start + returnedBytes,
    truncated,
    dropped: requested < entry.baseOffset,
    requestedOffset: requested,
    totalBytes: entry.outputBytes,
  };
}

function waitForOutput(entry, waitMs, idleMs, startBytes) {
  return new Promise((resolve) => {
    const started = Date.now();
    let timer = null;
    let settled = false;

    function finish(extra = {}) {
      if (settled) return;
      settled = true;
      if (timer) clearInterval(timer);
      resolve({
        idle: false,
        timedOut: false,
        closed: false,
        elapsedMs: Date.now() - started,
        outputDelta: Math.max(0, entry.outputBytes - startBytes),
        ...extra,
      });
    }

    if (waitMs <= 0) {
      finish({});
      return;
    }
    if (!isEntryAlive(entry)) {
      finish({ closed: true });
      return;
    }

    timer = setInterval(() => {
      // #339: a timer callback has no caller to catch it - an uncaught throw
      // here kills the host process. Settle as closed and record instead.
      try {
        const now = Date.now();
        if (!isEntryAlive(entry)) {
          finish({ closed: true });
          return;
        }
        const hasNew = entry.outputBytes > startBytes;
        if (hasNew && now - entry.lastOutputAt >= idleMs) {
          finish({ idle: true });
          return;
        }
        if (now - started >= waitMs) {
          finish({ timedOut: true });
        }
      } catch (err) {
        entry.lastError = (err && err.message) || String(err);
        finish({ closed: true });
      }
    }, Math.min(POLL_INTERVAL_MS, Math.max(1, Math.floor(idleMs / 2) || POLL_INTERVAL_MS)));
  });
}

function watchSession(entry) {
  const session = entry.session;
  // #339: every callback below runs inside somebody else's emit() (a plugin
  // child's forwarded event, a RemoteSession, a lazy proxy). A throw here
  // would propagate into that emitter and - for the process runtime - into
  // the transport dispatch that ultimately owned the MCP stdio process.
  // Record and swallow instead; the failure surface is entry.lastError.
  const guard = (fn) => (event = {}) => {
    try {
      fn(event);
    } catch (err) {
      entry.lastError = (err && err.message) || String(err);
    }
  };

  const handlers = {
    output: guard((event = {}) => appendOutput(entry, event.data)),
    shellClose: guard((event = {}) => {
      if (entry.closing) return;
      entry.closed = true;
      entry.exitCode = event.exitCode == null ? null : event.exitCode;
      entry.exitSignal = event.signal || null;
      entry.endedAt = Date.now();
      // closeSession never rejects (it settles internally); the catch is
      // belt-and-braces so this fire-and-forget path can never become an
      // unhandledRejection.
      void closeSession(entry).catch((err) => {
        entry.lastError = (err && err.message) || String(err);
      });
    }),
    disconnect: guard((event = {}) => {
      entry.closed = true;
      if (entry.exitCode == null && event && Object.prototype.hasOwnProperty.call(event, 'exitCode')) {
        entry.exitCode = event.exitCode == null ? null : event.exitCode;
        entry.exitSignal = event.signal || null;
      }
      entry.disconnectHadError = Boolean(event.hadError || event.error);
      entry.endedAt = Date.now();
    }),
    error: guard((event = {}) => {
      entry.lastError = event && event.error ? String(event.error) : String(event);
    }),
  };

  const subscribeOne = (name, fn) => {
    const ret = session.on(name, fn);
    // A proxy session's `.on` may be an async RPC in disguise: its rejection
    // must be handled here, not left as an unhandledRejection (#339).
    if (ret && typeof ret.catch === 'function') {
      ret.catch((err) => {
        entry.lastError = (err && err.message) || String(err);
      });
    }
  };

  if (session && typeof session.on === 'function') {
    for (const [name, fn] of Object.entries(handlers)) subscribeOne(name, fn);
    return;
  }
  // #338: sessions that expose an explicit subscription interface instead of
  // EventEmitter semantics subscribe through it. The process-runtime proxies
  // provide `.on`, so this is the fallback for other session kinds.
  if (session && typeof session.subscribe === 'function') {
    const ret = session.subscribe(handlers);
    if (ret && typeof ret.catch === 'function') {
      ret.catch((err) => {
        entry.lastError = (err && err.message) || String(err);
      });
    }
    return;
  }
  throw Object.assign(
    new Error('Session does not expose an event interface (on/subscribe)'),
    { code: 'SESSION_ATTACH_FAILED' },
  );
}

async function closeSession(entry) {
  if (!entry || entry.closing) return;
  entry.closing = true;
  try {
    if (entry.session && typeof entry.session.close === 'function') await entry.session.close();
  } catch (err) {
    entry.lastError = (err && err.message) || String(err);
  }
  entry.closed = true;
  entry.endedAt = Date.now();
  try {
    // #339: `removeAllListeners` on a proxy session may return a promise
    // (an RPC in the old connector proxy). Awaiting inside the try turns
    // its rejection into lastError instead of an unhandledRejection that
    // used to kill the headless server process.
    if (entry.session && typeof entry.session.removeAllListeners === 'function') {
      await entry.session.removeAllListeners();
    }
  } catch {
    /* best effort */
  }
}

function makeEntry(id, type, session, opts = {}) {
  return {
    id,
    type,
    owner: opts.owner || 'mcp',
    chatSessionId: opts.chatSessionId === undefined ? (opts.owner || 'mcp') : opts.chatSessionId,
    session,
    chunks: [],
    bufferBytes: 0,
    baseOffset: 0,
    outputBytes: 0,
    droppedBytes: 0,
    lastOffset: 0,
    lastOutputAt: Date.now(),
    createdAt: Date.now(),
    endedAt: null,
    closed: false,
    closing: false,
    exitCode: null,
    exitSignal: null,
    lastError: null,
    disconnectHadError: false,
    maxBufferBytes: Number.isInteger(opts.maxBufferBytes) && opts.maxBufferBytes > 0 ? opts.maxBufferBytes : maxSessionBufferBytes(),
  };
}

function publicEntryFields(entry) {
  return {
    sessionId: entry.id,
    target: entry.type,
    running: isEntryAlive(entry),
    closed: !!entry.closed,
    createdAt: entry.createdAt,
    endedAt: entry.endedAt || null,
    exitCode: entry.exitCode == null ? null : entry.exitCode,
    exitSignal: entry.exitSignal || null,
    lastOutputAt: entry.lastOutputAt,
    nextOffset: entry.lastOffset || 0,
    capturedBytes: entry.outputBytes || 0,
    lastError: entry.lastError || undefined,
    profileId: entry.profileId || undefined,
    profileName: entry.profileName || undefined,
    host: entry.host || undefined,
    port: entry.port || undefined,
    username: entry.username || undefined,
  };
}

function pruneRegistry(registry, now = Date.now(), opts = {}) {
  const retentionMs = Number.isInteger(opts.retentionMs) ? opts.retentionMs : CLOSED_RETENTION_MS;
  const maxTracked = Number.isInteger(opts.maxTrackedSessions) ? opts.maxTrackedSessions : MAX_TRACKED_SESSIONS;
  let removed = 0;

  for (const [id, entry] of [...registry.entries()]) {
    if (!entry.closed) continue;
    const age = now - (entry.endedAt || entry.createdAt || now);
    if (age < retentionMs) continue;
    void closeSession(entry).catch(() => {});
    registry.delete(id);
    removed++;
  }

  while (registry.size >= maxTracked) {
    const oldestClosed = [...registry.entries()]
      .filter(([, entry]) => entry.closed)
      .sort((a, b) => (a[1].endedAt || a[1].createdAt || 0) - (b[1].endedAt || b[1].createdAt || 0))[0];
    if (!oldestClosed) break;
    void closeSession(oldestClosed[1]).catch(() => {});
    registry.delete(oldestClosed[0]);
    removed++;
  }

  return removed;
}

function inferTarget(args) {
  const explicit = args.target == null ? null : String(args.target).toLowerCase();
  if (explicit) return ['ssh', 'local', 'profile'].includes(explicit) ? explicit : null;
  if (args.profileId || args.profileName || args.host || args.username || args.password || args.privateKey) return 'ssh';
  return 'local';
}

function resolveLocalCwd(value) {
  if (!value) return null;
  const resolved = path.resolve(String(value));
  try {
    if (!fs.statSync(resolved).isDirectory()) {
      return { failure: failSessionResult('CWD_NOT_DIRECTORY', `cwd is not a directory: ${resolved}`) };
    }
  } catch {
    return { failure: failSessionResult('CWD_NOT_FOUND', `cwd does not exist: ${resolved}`) };
  }
  return { cwd: resolved };
}

function outputResult(entry, read, status, waitMs, idleMs, extra = {}) {
  const result = {
    ok: true,
    code: status === 'closed' ? 'SESSION_CLOSED' : 'OK',
    exitCode: entry.exitCode == null ? null : entry.exitCode,
    ...publicEntryFields(entry),
    offset: read.offset,
    nextOffset: read.nextOffset,
    stdout: read.stdout,
    stderr: read.stderr,
    truncated: read.truncated,
    dropped: read.dropped,
    totalBytes: read.totalBytes,
    capturedBytes: entry.outputBytes,
    waitSeconds: waitMs / 1000,
    idleMs,
    ...extra,
  };

  if (read.dropped) {
    result.hint = `Oldest PTY output was evicted before offset ${read.requestedOffset}; read resumed at offset ${read.offset}.`;
  } else if (read.truncated) {
    result.hint = `Output capped at ${maxOutputBytes()} bytes. Read the remainder with offset ${read.nextOffset}.`;
  }
  return result;
}

function createSessionAttachTools(options = {}) {
  const log = options.log || new Logger('mcp-session-attach');
  const getMasterKey = options.getMasterKey || (async () => resolveMasterKey());
  const registry = options.registry || new Map();
  const createSshSession = options.createSshSession || (() => {
    throw Object.assign(new Error('SSH terminal runtime unavailable: no SSH session factory provided'), {
      code: 'SSH_RUNTIME_UNAVAILABLE',
    });
  });
  const createLocalSession = options.createLocalSession || (() => {
    try {
      const { LocalTerminalSession } = require('../connectors/local');
      return new LocalTerminalSession(log);
    } catch (err) {
      throw Object.assign(new Error(`Local terminal runtime unavailable: ${(err && err.message) || err}`), {
        code: 'LOCAL_TERMINAL_RUNTIME_UNAVAILABLE',
      });
    }
  });

  function ownerOf(entry) {
    return entry.owner || 'mcp';
  }

  function canRead(entry) {
    if (!options.owner) return true;
    if (options.crossSessionAccess) return true;
    if (ownerOf(entry) !== options.owner) return false;
    if (options.chatSessionId && entry.chatSessionId && entry.chatSessionId !== options.chatSessionId) return false;
    return true;
  }

  function canList(entry) {
    if (!options.owner) return true;
    if (ownerOf(entry) !== options.owner) return false;
    if (options.crossSessionAccess) return true;
    if (options.chatSessionId && entry.chatSessionId && entry.chatSessionId !== options.chatSessionId) return false;
    return true;
  }

  function canWrite(entry) {
    if (!options.owner) return true;
    if (ownerOf(entry) !== options.owner) return false;
    if (options.chatSessionId && entry.chatSessionId && entry.chatSessionId !== options.chatSessionId) return false;
    return true;
  }

  function accessDenied(sessionId) {
    return failSessionResult(
      'ACCESS_DENIED',
      `Session ${sessionId} is not accessible to this client`,
      'Call session_list to see sessions you can access.',
      { sessionId },
    );
  }

  return [
    {
      name: 'session_attach',
      description: 'Open a stateful interactive PTY session and return the first captured output. Prefer profileId/profileName for SSH; target defaults to SSH when SSH credentials/profile fields are present, otherwise local. Use session_send/session_read for the PTY stream, and session_close when done.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          target: { type: 'string', enum: typeof options.createProfileSession === 'function' ? ['ssh', 'local', 'profile'] : ['ssh', 'local'], description: 'Terminal target. Default: ssh when a profile is given, local otherwise. Use "profile" with profileId to open any registered terminal connector (AI chat).' },
          profileId: { type: 'string', description: 'YAET profile id from yaet_profiles. Preferred stable SSH identifier.' },
          profileName: { type: 'string', description: 'YAET profile name for SSH. Ignored when profileId is present.' },          rows: { type: 'number', description: 'PTY rows (default: 24).', default: DEFAULT_ROWS },
          cols: { type: 'number', description: 'PTY columns (default: 80).', default: DEFAULT_COLS },
          cwd: { type: 'string', description: 'Local terminal working directory; ignored for SSH.' },
          terminalExec: { type: 'string', description: 'Local shell executable; ignored for SSH.' },
          initCmd: { type: 'string', description: 'Optional shell command sent immediately after the PTY opens.' },
          command: { type: 'string', description: 'Optional first command to send, followed by Enter. Use session_send for follow-up input.' },
          waitSeconds: { type: 'number', description: 'Seconds to wait for initial output to settle (default: 1).', default: 1 },
          idleMs: { type: 'number', description: 'Milliseconds of quiet output considered idle (default: 400).', default: DEFAULT_IDLE_MS },
        },
        required: [],
      },
      handler: async (args = {}) => {
        try {
          assertProfileConnectionArgs(args);
        } catch (err) {
          return failSessionResult(err.code, err.message);
        }
        pruneRegistry(registry, Date.now(), options);

        const target = inferTarget(args);
        if (!target) {
          return failSessionResult('TARGET_INVALID', `Unsupported target: ${args.target}`, 'Use target "ssh" or "local".');
        }

        const rows = positiveInt(args.rows, DEFAULT_ROWS);
        const cols = positiveInt(args.cols, DEFAULT_COLS);
        const waitMs = parseWaitMs(args.waitSeconds, DEFAULT_ATTACH_WAIT_MS);
        const idleMs = parseIdleMs(args.idleMs, DEFAULT_IDLE_MS);
        const sessionId = newSessionId(target);

        const maxTrackedSessions = Number.isInteger(options.maxTrackedSessions)
          ? options.maxTrackedSessions
          : MAX_TRACKED_SESSIONS;
        if (registry.size >= maxTrackedSessions) {
          pruneRegistry(registry, Date.now(), options);
          if (registry.size >= maxTrackedSessions) {
            return failSessionResult('SESSION_LIMIT_REACHED', `Maximum ${maxTrackedSessions} MCP PTY sessions are already open`, 'Close an old session with session_close before attaching.');
          }
        }

        let entry = null;
        try {
          let connectOptions = { rows, cols };
          if (target === 'profile') {
            if (!args.profileId) {
              return failSessionResult('PROFILE_ID_REQUIRED', 'Missing profileId for target "profile"', 'Call yaet_profiles first.');
            }
            if (typeof options.createProfileSession !== 'function') {
              return failSessionResult('TARGET_UNSUPPORTED', 'target "profile" is not available in this process', 'Use target "ssh" or "local".');
            }
            entry = makeEntry(sessionId, 'profile', await options.createProfileSession(args.profileId), options);
            entry.profileId = args.profileId;
            connectOptions = { rows, cols };
          } else if (target === 'ssh') {
            const sshConfig = await resolveAgentProfileConfig(args, getMasterKey);
            entry = makeEntry(sessionId, target, createSshSession(sshConfig), options);
            entry.profileId = sshConfig.profileId || undefined;
            entry.profileName = sshConfig.profileName || undefined;
            entry.host = sshConfig.host || undefined;
            entry.port = sshConfig.port || undefined;
            entry.username = sshConfig.username || undefined;
            connectOptions = { rows, cols, initPath: args.initCmd ? undefined : undefined, initCmd: args.initCmd };
          } else {
            const cwd = resolveLocalCwd(args.cwd);
            if (cwd && cwd.failure) return cwd.failure;
            entry = makeEntry(sessionId, target, createLocalSession({ cwd: cwd && cwd.cwd, terminalExec: args.terminalExec }), options);
            connectOptions = { rows, cols, cwd: cwd && cwd.cwd, terminalExec: args.terminalExec };
          }

          watchSession(entry);
          registry.set(sessionId, entry);
          await entry.session.connect(connectOptions);

          if (target === 'local' && args.initCmd) {
            try {
              await entry.session.write(`${String(args.initCmd).replace(/[\r\n]/g, '')}\n`);
            } catch (err) {
              entry.lastError = (err && err.message) || String(err);
              entry.closed = true;
            }
          }

          if (args.command) {
            try {
              await entry.session.write(`${String(args.command).replace(/[\r\n]/g, '')}\n`);
            } catch (err) {
              entry.lastError = (err && err.message) || String(err);
              entry.closed = true;
            }
          }

          const waited = await waitForOutput(entry, waitMs, idleMs, 0);
          const read = readOutput(entry, entry.lastOffset);
          entry.lastOffset = read.nextOffset;
          return outputResult(entry, read, waited.closed ? 'closed' : 'open', waitMs, idleMs, {
            rows,
            cols,
            idle: waited.idle,
            timedOut: !!waited.timedOut,
            closed: entry.closed,
          });
        } catch (err) {
          if (entry) {
            await closeSession(entry);
            registry.delete(sessionId);
          }
          return classifySessionError(err, { sessionId, target });
        }
      },
    },
    {
      name: 'session_send',
      description: 'Send input to an open MCP PTY session, wait briefly for output to settle, and return the captured stdout delta since the previous send/read. Set raw:true to write control characters without appending Enter.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sessionId: { type: 'string', description: 'Session id returned by session_attach.' },
          input: { type: 'string', description: 'Input text. A newline is appended unless raw is true.' },
          raw: { type: 'boolean', description: 'Send input exactly as provided without appending a newline.', default: false },
          waitSeconds: { type: 'number', description: 'Seconds to wait for output to settle after writing (default: 1).', default: 1 },
          idleMs: { type: 'number', description: 'Milliseconds of quiet output considered idle (default: 400).', default: DEFAULT_IDLE_MS },
        },
        required: ['sessionId', 'input'],
      },
      handler: async (args = {}) => {
        const sessionId = args.sessionId;
        if (!sessionId) return failSessionResult('SESSION_ID_REQUIRED', 'Missing sessionId', 'Call session_attach first.');
        if (args.input == null) return failSessionResult('INPUT_REQUIRED', 'Missing input', 'Provide input text, or use session_read to observe output.');

        const entry = registry.get(sessionId);
        if (!entry) {
          return failSessionResult('SESSION_NOT_FOUND', `Session not found: ${sessionId}`, 'Call session_list to see tracked sessions.', { sessionId });
        }
        if (entry.closed) {
          return failSessionResult('SESSION_CLOSED', `Session is closed: ${sessionId}`, 'Call session_close or open a new session.', { sessionId });
        }
        if (!canWrite(entry)) return accessDenied(sessionId);

        const waitMs = parseWaitMs(args.waitSeconds, DEFAULT_SEND_WAIT_MS);
        const idleMs = parseIdleMs(args.idleMs, DEFAULT_IDLE_MS);
        const text = args.raw ? String(args.input) : `${String(args.input)}\n`;

        try {
          const written = await entry.session.write(text);
          if (!written) {
            entry.closed = true;
            entry.endedAt = Date.now();
            entry.lastError = entry.lastError || 'PTY write returned false';
            return failSessionResult('SESSION_CLOSED', `Session is not writable: ${sessionId}`, entry.lastError, { sessionId });
          }

          const startBytes = entry.outputBytes;
          const waited = await waitForOutput(entry, waitMs, idleMs, startBytes);
          const read = readOutput(entry, entry.lastOffset);
          entry.lastOffset = read.nextOffset;
          return outputResult(entry, read, waited.closed ? 'closed' : 'send', waitMs, idleMs, {
            idle: waited.idle,
            timedOut: !!waited.timedOut,
            outputBytes: waited.outputDelta,
            closed: entry.closed,
          });
        } catch (err) {
          return classifySessionError(err, { sessionId });
        }
      },
    },
    {
      name: 'session_read',
      description: 'Read PTY output from an open MCP session. By default reads the delta since the previous read/send; use offset for byte-exact paging. Can optionally wait for output to settle.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sessionId: { type: 'string', description: 'Session id returned by session_attach.' },
          offset: { type: 'number', description: 'Byte offset to read from. Default: last offset returned for this session.' },
          lastN: { type: 'number', description: 'Return only the last N output lines instead of a byte delta (AI chat style).' },
          limitBytes: { type: 'number', description: `Maximum bytes to return (default: ${maxOutputBytes()}).` },
          waitSeconds: { type: 'number', description: 'Seconds to wait for new output to settle (default: 0).', default: 0 },
          idleMs: { type: 'number', description: 'Milliseconds of quiet output considered idle (default: 400).', default: DEFAULT_IDLE_MS },
        },
        required: ['sessionId'],
      },
      handler: async (args = {}) => {
        const sessionId = args.sessionId;
        if (!sessionId) return failSessionResult('SESSION_ID_REQUIRED', 'Missing sessionId', 'Call session_attach first.');
        const entry = registry.get(sessionId);
        if (!entry) {
          return failSessionResult('SESSION_NOT_FOUND', `Session not found: ${sessionId}`, 'Call session_list to see tracked sessions.', { sessionId });
        }
        if (!canRead(entry)) return accessDenied(sessionId);

        if (args.lastN != null) {
          const n = Math.max(1, Math.min(1000, Number(args.lastN) || 50));
          const text = Array.isArray(entry.chunks)
            ? Buffer.concat(entry.chunks).toString('utf8')
            : (entry.buffer || []).map((b) => b.data).join('');
          const stdout = text.split(/\r?\n/).slice(-n).join('\n');
          return {
            ...buildExecResult({ ok: true, exitCode: null, stdout, stderr: '' }),
            ...publicEntryFields(entry),
          };
        }

        try {
          const waitMs = parseWaitMs(args.waitSeconds, DEFAULT_READ_WAIT_MS);
          const idleMs = parseIdleMs(args.idleMs, DEFAULT_IDLE_MS);
          const offset = args.offset == null ? entry.lastOffset : Number(args.offset);
          const startBytes = entry.outputBytes;
          const waited = await waitForOutput(entry, waitMs, idleMs, startBytes);
          const read = readOutput(entry, offset, args.limitBytes);
          entry.lastOffset = read.nextOffset;
          return outputResult(entry, read, waited.closed ? 'closed' : 'read', waitMs, idleMs, {
            idle: waited.idle,
            timedOut: !!waited.timedOut,
            outputBytes: waited.outputDelta,
            closed: entry.closed,
          });
        } catch (err) {
          // #339: read failures land as a SESSION_* result, never a bare
          // rejection travelling up through the tool runner.
          return classifySessionError(err, { sessionId });
        }
      },
    },
    {
      name: 'session_close',
      description: 'Close an MCP PTY session and remove it from the server session registry.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sessionId: { type: 'string', description: 'Session id returned by session_attach.' },
        },
        required: ['sessionId'],
      },
      handler: async (args = {}) => {
        const sessionId = args.sessionId;
        if (!sessionId) return failSessionResult('SESSION_ID_REQUIRED', 'Missing sessionId', 'Call session_attach first.');
        const entry = registry.get(sessionId);
        if (!entry) {
          return failSessionResult('SESSION_NOT_FOUND', `Session not found: ${sessionId}`, 'Call session_list to see tracked sessions.', { sessionId });
        }
        if (!canWrite(entry)) return accessDenied(sessionId);

        try {
          const read = readOutput(entry, entry.lastOffset);
          entry.lastOffset = read.nextOffset;
          await closeSession(entry);
          return {
            ok: true,
            code: 'OK',
            exitCode: null,
            ...publicEntryFields(entry),
            closed: true,
            offset: read.offset,
            nextOffset: read.nextOffset,
            stdout: read.stdout,
            stderr: read.stderr,
            truncated: read.truncated,
            dropped: read.dropped,
            totalBytes: read.totalBytes,
            capturedBytes: entry.outputBytes,
          };
        } catch (err) {
          return classifySessionError(err, { sessionId });
        } finally {
          registry.delete(sessionId);
        }
      },
    },
    {
      name: 'session_list',
      description: 'List MCP PTY sessions currently tracked by this MCP server process, including closed sessions not yet pruned.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {},
        required: [],
      },
      handler: async () => {
        pruneRegistry(registry, Date.now(), options);
        const sessions = [...registry.values()].filter(canList).map(publicEntryFields);
        return { ok: true, code: 'OK', count: sessions.length, sessions };
      },
    },
  ];
}

module.exports = { createSessionAttachTools };
