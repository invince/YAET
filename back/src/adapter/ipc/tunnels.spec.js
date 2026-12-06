/**
 * Tunnels IPC adapter: it no longer owns an approval table/channel. Inbound
 * approvals go through the shared policy approval queue owned by the host.
 * Run: node --test back/src/adapter/ipc/tunnels.spec.js
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const handlers = {};
require.cache[require.resolve('electron')] = {
  exports: {
    app: { on: () => {} },
    ipcMain: {
      handle: (channel, fn) => { handlers[channel] = fn; },
      on: (channel, fn) => { handlers[channel] = fn; },
    },
  },
  loaded: true,
};

const { initTunnelsIpcHandler, getService } = require('./tunnels');

const log = { info: () => {}, warn: () => {}, error: () => {} };
const mainWindow = {
  isDestroyed: () => false,
  webContents: { send: () => {} },
};

describe('tunnels IPC adapter', () => {
  it('registers tunnel lifecycle handlers and no approval channels', () => {
    const queue = { request: async () => ({ approved: false }), cancelWhere: () => 0 };
    const tunnels = initTunnelsIpcHandler(log, { approvalQueue: queue }, mainWindow);
    assert.equal(getService(log, { approvalQueue: queue }), tunnels);
    for (const channel of ['tunnels.list', 'tunnels.start', 'tunnels.stop', 'tunnels.stop-all']) {
      assert.equal(typeof handlers[channel], 'function', channel);
    }
    assert.equal(handlers['tunnels.approval-resolve'], undefined);
    assert.equal(tunnels.approvalQueue, queue);
  });
});
