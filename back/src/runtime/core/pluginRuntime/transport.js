/**
 * Transports for the plugin runtime (#306 D1-a).
 *
 * Both transports expose the same interface:
 *   { send(msg), onMessage(cb), onExit(cb), onStderr(cb), kill(signal), pid }
 *
 * `send`/`onMessage` run the payload through protocol.encode/decode, so the
 * caller only ever sees live values (Buffer/Error included).
 *
 * The Electron transport takes `utilityProcess` as an argument instead of
 * requiring `electron` — this file stays runtime-only and headless.
 */

const path = require('path');
const { fork } = require('child_process');
const { encode, decode } = require('./protocol');

function attachCommon(child, { onMessage, onExit, onStderr }) {
  child.on('message', (raw) => {
    for (const cb of onMessage) cb(decode(raw));
  });
  child.on('exit', (code, signal) => {
    for (const cb of onExit) cb(code, signal);
  });
  if (child.stderr && typeof child.stderr.on === 'function') {
    child.stderr.on('data', (chunk) => {
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      for (const cb of onStderr) cb(text);
    });
  }
}

function createForkTransport({ entry, args = [], env, execArgv }) {
  const options = {
    env,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  };
  // Omitted execArgv keeps fork's default (inherit the parent's), exactly as
  // before #306 D2. When present it carries the Node permission model flags.
  if (execArgv) options.execArgv = execArgv;
  const child = fork(entry, args, options);

  const onMessage = [];
  const onExit = [];
  const onStderr = [];
  attachCommon(child, { onMessage, onExit, onStderr });

  return {
    send(msg) {
      child.send(encode(msg));
    },
    onMessage(cb) {
      onMessage.push(cb);
    },
    onExit(cb) {
      onExit.push(cb);
    },
    onStderr(cb) {
      onStderr.push(cb);
    },
    kill(signal) {
      try {
        child.kill(signal);
      } catch {}
    },
    get pid() {
      return child.pid;
    },
  };
}

function createUtilityProcessTransport({ utilityProcess, entry, args = [], env, execArgv }) {
  const pluginId = (env && env.YAET_PLUGIN_ID) || path.basename(path.dirname(entry));
  const options = {
    serviceName: `yaet-plugin-${pluginId}`,
    env,
  };
  if (execArgv) options.execArgv = execArgv;
  const child = utilityProcess.fork(entry, args, options);

  const onMessage = [];
  const onExit = [];
  const onStderr = [];
  child.on('message', (raw) => {
    for (const cb of onMessage) cb(decode(raw));
  });
  child.on('exit', (code, signal) => {
    for (const cb of onExit) cb(code, signal);
  });
  if (child.stderr && typeof child.stderr.on === 'function') {
    child.stderr.on('data', (chunk) => {
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      for (const cb of onStderr) cb(text);
    });
  }

  return {
    send(msg) {
      child.postMessage(encode(msg));
    },
    onMessage(cb) {
      onMessage.push(cb);
    },
    onExit(cb) {
      onExit.push(cb);
    },
    onStderr(cb) {
      onStderr.push(cb);
    },
    kill(signal) {
      try {
        child.kill(signal);
      } catch {}
    },
    get pid() {
      return child.pid;
    },
  };
}

module.exports = { createForkTransport, createUtilityProcessTransport };
