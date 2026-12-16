const { ipcMain } = require('electron');
const { openLocal, closeRegistered } = require('../../../runtime/ops/sessions');

/**
 * Local terminal transport.
 *
 * Lifecycle (create + connect + register + close) belongs to runtime/ops —
 * the same registry the agent-side session_* tools read. This handler keeps
 * only what is transport-specific: forwarding output to the renderer and the
 * id -> {process, callback, resize} map used by terminalHandler.js.
 */
function initLocalTerminalIpcHandler(settings, log, terminalMap, registry, recorder) {

  ipcMain.on('session.open.terminal.local', async (event, data) => {
    try {
      const session = await openLocal({
        id: data.id,
        log,
        registry,
        terminalExec: data.terminalExec,
        config: data.config,
      });

      session.on('output', ({ data: output }) => {
        if (recorder) recorder.output(data.id, output); // C1
        event.sender.send('terminal.output', { id: data.id, data: output });
      });

      terminalMap.set(data.id, {
        type: 'local',
        process: session.process,
        callback: (input) => session.write(input),
        resize: (cols, rows) => session.process?.resize(cols, rows),
        close: () => { try { session.close(); } catch { /* ignore */ } },
      });
    } catch (err) {
      event.sender.send('error', { category: 'local', id: data.id, error: err.message });
    }
  });

  ipcMain.on('session.close.terminal.local', (event, data) => {
    closeRegistered(registry, data.id);
    if (terminalMap && typeof terminalMap.delete === 'function') terminalMap.delete(data.id);
  });
}

module.exports = { initLocalTerminalIpcHandler };
