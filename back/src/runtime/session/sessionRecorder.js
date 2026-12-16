/**
 * Live terminal-session recording (roadmap C1).
 *
 * One asciinema v2 `.cast` file per recording under <configDir>/recordings/.
 * Fed by the transport layers - local PTY output, plugin terminal output and
 * the renderer's input/resize - so a recording is the same byte stream the
 * user saw, for every terminal type. The registry is plain Node and has no
 * Electron dependency; the desktop app wires it today, a headless entry can
 * wire the same instance when it needs recordings.
 *
 * The registry never invents data: output/input/resize for a session that is
 * not recording are no-ops, and every write goes straight to the file so a
 * crash loses at most the last chunk.
 */
const fs = require('fs');
const path = require('path');
const { AsciinemaRecorder } = require('./asciinema');

function safeId(id) {
  return String(id == null ? '' : id).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'session';
}

function stamp(ms) {
  return new Date(ms).toISOString().replace(/[:.]/g, '-');
}

class SessionRecorderRegistry {
  /**
   * @param {object} opts
   * @param {Function} opts.dir  () => recordings directory
   * @param {object} opts.log
   * @param {Function} [opts.now]
   */
  constructor({ dir, log, now = () => Date.now() }) {
    this.dir = dir;
    this.log = log;
    this.now = now;
    this.active = new Map(); // session id -> { rec, stream, file }
  }

  recordingsDir() {
    return this.dir();
  }

  isRecording(id) {
    return this.active.has(id);
  }

  /** Start recording `id`; returns the file path (or the existing one). */
  start(id, { cols = 80, rows = 24, title = '' } = {}) {
    const existing = this.active.get(id);
    if (existing) return existing.file;

    const dir = this.recordingsDir();
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${safeId(id)}-${stamp(this.now())}.cast`);
    const rec = new AsciinemaRecorder({ cols, rows, title, now: this.now });
    const stream = fs.createWriteStream(file, { flags: 'wx' });
    stream.on('error', (err) => this.log && this.log.error(`[recording] write failed for ${file}: ${err.message}`));
    stream.write(JSON.stringify(rec.header) + '\n');
    this.active.set(id, { rec, stream, file });
    return file;
  }

  _emit(id, fn) {
    const entry = this.active.get(id);
    if (!entry) return;
    const before = entry.rec.events.length;
    fn(entry.rec);
    if (entry.rec.events.length > before) {
      entry.stream.write(JSON.stringify(entry.rec.events[entry.rec.events.length - 1]) + '\n');
    }
  }

  output(id, data) { this._emit(id, (rec) => rec.output(data)); }

  input(id, data) { this._emit(id, (rec) => rec.input(data)); }

  resize(id, cols, rows) { this._emit(id, (rec) => rec.resize(cols, rows)); }

  /** Stop recording `id`; returns the file path or null when it was not recording. */
  stop(id) {
    const entry = this.active.get(id);
    if (!entry) return null;
    this.active.delete(id);
    entry.stream.end();
    return entry.file;
  }

  stopAll() {
    for (const id of [...this.active.keys()]) this.stop(id);
  }
}

module.exports = { SessionRecorderRegistry, safeId };
