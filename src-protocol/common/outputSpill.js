/**
 * Disk spill for oversized command output (step 4 of the output-cap plan).
 *
 * Truncation is the default answer to a big command: the agent gets the first
 * `maxOutputBytes` and a `totalBytes` it can reason about. Some jobs really do
 * need the whole thing, and raising the cap is the wrong fix — that is exactly
 * how a `yes` or a runaway `journalctl` takes the process down.
 *
 * So instead of a bigger buffer, the full stream goes to a temp file while
 * memory keeps only the first cap. The result then carries an `outputId`, and
 * `exec_read({ outputId, offset, limitBytes })` pages through the file.
 *
 * Safety rails mirror execDetached: one temp dir per output, a per-entry disk
 * quota (a remote `yes` cannot fill /tmp), a retention window, a cap on tracked
 * entries, and best-effort cleanup when the process exits.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');

const DEFAULT_RETENTION_MS = 60 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 20;
const DEFAULT_MAX_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 1024 * 1024 * 1024; // 1 GiB across all live spills
const READ_DEFAULT_LIMIT = 64 * 1024;

const activeDirs = new Set();
let exitHookInstalled = false;

function cleanupDir(dir) {
  if (!dir) return;
  activeDirs.delete(dir);
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

function installExitCleanup() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  const cleanupAll = () => {
    for (const dir of [...activeDirs]) cleanupDir(dir);
  };
  process.once('exit', cleanupAll);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    try {
      process.once(signal, () => {
        cleanupAll();
        process.exit(0);
      });
    } catch {
      /* not all signals are trappable everywhere */
    }
  }
}

function envPositiveInt(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** Writable that forwards to a file until the entry's disk quota is hit. */
class QuotaSink extends Writable {
  constructor(filePath, entry) {
    super();
    this.file = fs.createWriteStream(filePath);
    this.entry = entry;
    this.bytesWritten = 0;
    this.file.on('error', () => {
      entry.writeError = true;
    });
  }

  _write(chunk, encoding, callback) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
    if (this.entry.quotaExceeded) {
      callback();
      return;
    }
    // Two ceilings: this output's own quota, and the store-wide budget so a
    // handful of big spills cannot fill /tmp between retention sweeps.
    const storeFull = this.entry.store
      && this.entry.store.bytes + buffer.length > this.entry.store.maxTotalBytes;
    if (storeFull || this.entry.fileBytes + buffer.length > this.entry.maxBytes) {
      this.entry.quotaExceeded = true;
      this.entry.storeFull = Boolean(storeFull);
      callback();
      return;
    }
    this.entry.fileBytes += buffer.length;
    this.entry.storeBytes += buffer.length;
    if (this.entry.store) this.entry.store.bytes += buffer.length;
    this.bytesWritten += buffer.length;
    if (this.file.write(buffer)) callback();
    else this.file.once('drain', callback);
  }

  _final(callback) {
    this.file.end(callback);
  }

  _destroy(err, callback) {
    try { this.file.destroy(); } catch { /* ignore */ }
    callback(err);
  }
}

function fileSize(filePath) {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

function looksBinary(buffer) {
  const limit = Math.min(buffer.length, 4096);
  for (let i = 0; i < limit; i += 1) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

function readSlice(filePath, offset, limitBytes) {
  const total = fileSize(filePath);
  const start = Math.max(0, Math.min(Number(offset) || 0, total));
  const limit = Math.max(0, Number(limitBytes) || READ_DEFAULT_LIMIT);
  const length = Math.min(limit, Math.max(0, total - start));
  if (length === 0) {
    return { content: '', bytesRead: 0, totalBytes: total, offset: start, hasMore: start < total };
  }
  const buffer = Buffer.alloc(length);
  const fd = fs.openSync(filePath, 'r');
  try {
    fs.readSync(fd, buffer, 0, length, start);
  } finally {
    fs.closeSync(fd);
  }
  const binary = looksBinary(buffer);
  let text = binary ? buffer.toString('base64') : buffer.toString('utf8');
  if (!binary && start + length < total && text.endsWith('\uFFFD')) text = text.slice(0, -1);
  return {
    content: text,
    bytesRead: length,
    totalBytes: total,
    offset: start,
    hasMore: start + length < total,
    binary,
  };
}

function releaseEntry(entry) {
  if (!entry || !entry.store) return;
  entry.store.bytes = Math.max(0, entry.store.bytes - (entry.storeBytes || 0));
  entry.storeBytes = 0;
}

function createSpillStore(options = {}) {
  const retentionMs = options.retentionMs
    || envPositiveInt('YAET_MCP_SPILL_RETENTION_MS', DEFAULT_RETENTION_MS);
  const maxEntries = options.maxEntries
    || envPositiveInt('YAET_MCP_SPILL_MAX_ENTRIES', DEFAULT_MAX_ENTRIES);
  const maxBytes = options.maxBytes
    || envPositiveInt('YAET_MCP_SPILL_MAX_BYTES', DEFAULT_MAX_BYTES);
  const maxTotalBytes = options.maxTotalBytes
    || envPositiveInt('YAET_MCP_SPILL_MAX_TOTAL_BYTES', DEFAULT_MAX_TOTAL_BYTES);

  const entries = new Map();
  // `store` is handed to each entry so the sinks can charge the shared budget.
  const store = { bytes: 0, maxTotalBytes };
  let seq = 0;
  installExitCleanup();

  function prune(now = Date.now()) {
    const finished = [...entries.values()]
      .filter((entry) => entry.closed)
      .sort((a, b) => a.closedAt - b.closedAt);
    for (const entry of finished) {
      if (now - entry.closedAt > retentionMs) {
        entries.delete(entry.id);
        releaseEntry(entry);
        cleanupDir(entry.dir);
      }
    }
    const stillFinished = [...entries.values()]
      .filter((entry) => entry.closed)
      .sort((a, b) => a.closedAt - b.closedAt);
    while (stillFinished.length > maxEntries) {
      const victim = stillFinished.shift();
      entries.delete(victim.id);
      releaseEntry(victim);
      cleanupDir(victim.dir);
    }
  }

  function open(openOptions = {}) {
    prune();
    const id = `out_${Date.now().toString(36)}_${(seq += 1).toString(36)}`;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-mcp-output-'));
    activeDirs.add(dir);
    const entry = {
      id,
      dir,
      store,
      storeBytes: 0,
      storeFull: false,
      closed: false,
      closedAt: null,
      createdAt: Date.now(),
      maxBytes: Number.isFinite(openOptions.maxBytes) ? openOptions.maxBytes : maxBytes,
      fileBytes: 0,
      quotaExceeded: false,
      writeError: false,
      stdoutPath: path.join(dir, 'stdout.log'),
      stderrPath: path.join(dir, 'stderr.log'),
    };
    entry.sinks = {
      stdout: new QuotaSink(entry.stdoutPath, entry),
      stderr: new QuotaSink(entry.stderrPath, entry),
    };
    entries.set(id, entry);

    return {
      id,
      sinks: entry.sinks,
      get quotaExceeded() {
        return entry.quotaExceeded;
      },
      async finalize() {
        if (!entry.closed) {
          await Promise.all(Object.values(entry.sinks).map((sink) => new Promise((resolve) => {
            if (sink.writableEnded || sink.destroyed) { resolve(); return; }
            sink.once('finish', resolve);
            sink.once('error', resolve);
            sink.once('close', resolve);
            sink.end();
          })));
          entry.closed = true;
          entry.closedAt = Date.now();
        }
        const stdoutBytes = fileSize(entry.stdoutPath);
        const stderrBytes = fileSize(entry.stderrPath);
        return {
          outputId: entry.id,
          dir: entry.dir,
          stdoutBytes,
          stderrBytes,
          fileBytes: stdoutBytes + stderrBytes,
          quotaExceeded: entry.quotaExceeded,
          writeError: entry.writeError,
        };
      },
    };
  }

  function get(outputId) {
    return entries.get(outputId) || null;
  }

  function read({ outputId, stream = 'stdout', offset = 0, limitBytes = READ_DEFAULT_LIMIT }) {
    const entry = entries.get(outputId);
    if (!entry) {
      return { ok: false, code: 'OUTPUT_NOT_FOUND', error: `No spilled output with id '${outputId}'`, outputId };
    }
    const filePath = stream === 'stderr' ? entry.stderrPath : entry.stdoutPath;
    const slice = readSlice(filePath, offset, limitBytes);
    return {
      ok: true,
      outputId,
      stream: stream === 'stderr' ? 'stderr' : 'stdout',
      content: slice.content,
      offset: slice.offset,
      bytesRead: slice.bytesRead,
      totalBytes: slice.totalBytes,
      truncated: slice.hasMore,
      binary: Boolean(slice.binary),
      ...(slice.hasMore
        ? { hint: `Read ${slice.bytesRead} of ${slice.totalBytes} bytes. Call again with offset=${slice.offset + slice.bytesRead}.` }
        : {}),
      ...(entry.quotaExceeded
        ? {
          quotaExceeded: true,
          quotaHint: entry.storeFull
            ? 'The shared spill budget was exhausted; the tail of this output was not written to disk.'
            : 'This output hit its own spill quota; the tail was not written to disk.',
        }
        : {}),
    };
  }

  return {
    open,
    get,
    read,
    prune,
    list: () => [...entries.values()].map((entry) => ({
      outputId: entry.id,
      closed: entry.closed,
      expired: false,
      fileBytes: fileSize(entry.stdoutPath) + fileSize(entry.stderrPath),
      createdAt: entry.createdAt,
    })),
    _private: { entries, activeDirs, cleanupDir, maxEntries, retentionMs, maxBytes },
  };
}

/** Process-wide store used by the MCP/ACP tool layer. */
let sharedStore = null;
function getSpillStore() {
  if (!sharedStore) sharedStore = createSpillStore();
  return sharedStore;
}

module.exports = {
  createSpillStore,
  getSpillStore,
  READ_DEFAULT_LIMIT,
  DEFAULT_RETENTION_MS,
  DEFAULT_MAX_ENTRIES,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_TOTAL_BYTES,
};
