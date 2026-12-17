/**
 * asciinema v2 (.cast) recording format (roadmap C1).
 *
 * A recording is JSONL: one header object, then `[time, type, data]` events
 * where time is seconds since the start, type is 'o' (output), 'i' (input) or
 * 'r' (resize, data "COLSxROWS"). Output data is kept byte-for-byte - it is
 * the terminal's own escape stream - so a replay of the 'o' events reproduces
 * exactly what the user saw. Pure module: no IO, no Electron.
 */

const DEFAULT_ENV = Object.freeze({ TERM: 'xterm-256color' });

function roundTime(seconds) {
  return Math.round(seconds * 1e6) / 1e6;
}

class AsciinemaRecorder {
  /**
   * @param {object} opts
   * @param {number} [opts.cols]  initial width
   * @param {number} [opts.rows]  initial height
   * @param {string} [opts.title]
   * @param {Function} [opts.now] injectable clock (ms), for tests
   */
  constructor({ cols = 80, rows = 24, title = '', now = () => Date.now(), env = DEFAULT_ENV } = {}) {
    this.now = now;
    this.startedAt = now();
    this.header = {
      version: 2,
      width: cols,
      height: rows,
      timestamp: Math.floor(this.startedAt / 1000),
      env: { ...env },
    };
    if (title) this.header.title = String(title);
    this.events = [];
  }

  elapsed(at) {
    const ms = (at === undefined ? this.now() : at) - this.startedAt;
    return roundTime(Math.max(0, ms) / 1000);
  }

  _push(type, data, at) {
    if (data === undefined || data === null || data === '') return false;
    this.events.push([this.elapsed(at), type, String(data)]);
    return true;
  }

  output(data, at) { return this._push('o', data, at); }

  input(data, at) { return this._push('i', data, at); }

  resize(cols, rows, at) {
    if (!(cols > 0) || !(rows > 0)) return false;
    this.events.push([this.elapsed(at), 'r', `${cols}x${rows}`]);
    return true;
  }

  /** Header line + one line per event, exactly what goes on disk. */
  serialize() {
    const lines = [JSON.stringify(this.header)];
    for (const event of this.events) lines.push(JSON.stringify(event));
    return lines.join('\n') + '\n';
  }
}

/**
 * Parse a .cast file. Malformed event lines are counted and skipped rather
 * than aborting the whole replay - a truncated recording is still playable up
 * to the truncation.
 */
function parseAsciinema(text) {
  const lines = String(text == null ? '' : text).split('\n').filter((line) => line.trim());
  if (lines.length === 0) throw new Error('empty recording');
  let header;
  try {
    header = JSON.parse(lines[0]);
  } catch {
    throw new Error('invalid recording header');
  }
  if (!header || header.version !== 2) {
    throw new Error(`unsupported asciinema version: ${header && header.version}`);
  }

  const events = [];
  let skipped = 0;
  for (const line of lines.slice(1)) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      skipped++;
      continue;
    }
    if (!Array.isArray(event) || event.length < 3
        || typeof event[0] !== 'number' || typeof event[1] !== 'string') {
      skipped++;
      continue;
    }
    events.push([event[0], event[1], String(event[2])]);
  }
  return { header, events, skipped };
}

/** Concatenated output events - the byte stream a replay would print. */
function replayOutput(events) {
  return (events || []).filter((e) => e[1] === 'o').map((e) => e[2]).join('');
}

module.exports = { AsciinemaRecorder, parseAsciinema, replayOutput };
