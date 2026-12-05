const { ipcMain, app } = require('electron');
const {
  createCustomProcessOps,
  extractProgramName,
  validateExecutable,
  resolveViaPath,
} = require('../../runtime/ops/exec');

function initCustomSessionHandler(log) {
  const ops = createCustomProcessOps({ log });

  // Clean up all child processes on app quit.
  app.on('will-quit', () => ops.closeAll());

  ipcMain.on('session.open.custom', async (event, { command }) => {
    try {
      await ops.open(command);
    } catch (err) {
      log.error(err.message);
    }
  });

  ipcMain.on('session.close.custom', (event, { sessionKey } = {}) => {
    if (sessionKey) ops.close(sessionKey);
  });
}

module.exports = { initCustomSessionHandler, extractProgramName, validateExecutable, resolveViaPath };
