/**
 * Session recording IPC (roadmap C1).
 *
 * Channels (allow-listed in preload.js CORE_INVOKE_CHANNELS):
 *   'session.record.start'  {id, cols, rows, title} -> {recording, file}
 *   'session.record.stop'   {id}                    -> {recording, file, path}
 *   'session.record.status' {id}                    -> {recording}
 *
 * The renderer only names a session id; the file path is chosen by the
 * registry (recordings dir) and never supplied by the caller. Starting is
 * refused when the user turned recording off in settings (the button is
 * hidden too, but the gate must not depend on the renderer).
 */
function initSessionRecordIpc(ipcMain, recorder, getSettings = () => null) {
  ipcMain.handle('session.record.start', (_event, data = {}) => {
    const id = String(data.id || '');
    if (!id) throw new Error('id is required');
    const settings = getSettings();
    if (settings && settings.terminal && settings.terminal.recordingEnabled === false) {
      const error = new Error('Terminal recording is disabled in settings.');
      error.code = 'RECORDING_DISABLED';
      throw error;
    }
    const file = recorder.start(id, {
      cols: Number(data.cols) || 80,
      rows: Number(data.rows) || 24,
      title: data.title ? String(data.title) : '',
    });
    return { recording: true, file: file.split(/[\\/]/).pop() };
  });

  ipcMain.handle('session.record.stop', (_event, data = {}) => {
    const file = recorder.stop(String(data.id || ''));
    return { recording: false, file: file ? file.split(/[\\/]/).pop() : null, path: file };
  });

  ipcMain.handle('session.record.status', (_event, data = {}) => ({
    recording: recorder.isRecording(String(data.id || '')),
  }));
}

module.exports = { initSessionRecordIpc };
