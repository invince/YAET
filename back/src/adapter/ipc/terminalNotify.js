/**
 * `terminal.notify` — main-side completion notification (roadmap C3).
 *
 * The renderer detects the signal in terminal output (BEL / OSC 9 / OSC 777,
 * see front completion-notify.ts) and forwards a small payload here because
 * the renderer's CSP (connect-src 'self' + loopback) forbids webhook POSTs
 * to arbitrary URLs. Main process:
 *   - shows an OS notification (Electron Notification, when available)
 *   - POSTs the payload as JSON to the webhook URL configured in
 *     settings.json (`terminal.completionNotifyWebhookUrl`); the renderer
 *     must not supply the URL — settings are the user's own config, read
 *     here, so a compromised renderer cannot turn this into an SSRF oracle.
 *
 * Dependencies are injected for testability; production wiring is in
 * electronMain via initTerminalNotifyIpc.
 */
const fs = require('fs');
const path = require('path');
const { getAppConfigPath } = require('../../runtime/services/envConfig');

function readWebhookUrlFromSettings(settingsPath) {
  try {
    const raw = fs.readFileSync(path.join(settingsPath || getAppConfigPath(), 'settings.json'), 'utf8');
    const settings = JSON.parse(raw);
    const url = settings && settings.terminal && settings.terminal.completionNotifyWebhookUrl;
    return typeof url === 'string' && url.trim() ? url.trim() : null;
  } catch {
    return null;
  }
}

function sanitizePayload(data = {}) {
  const text = String((data && data.text) || '').slice(0, 500);
  const title = String((data && data.title) || 'YAET').slice(0, 200);
  const session = String((data && data.session) || '').slice(0, 200);
  return { title, text, session };
}

function createTerminalNotifier({ notificationCtor = null, fetchImpl = null, readWebhookUrl = null, log = console } = {}) {
  return {
    async notify(data = {}) {
      const { title, text, session } = sanitizePayload(data);
      let osNotified = false;
      if (notificationCtor && notificationCtor.isSupported && notificationCtor.isSupported()) {
        try {
          new notificationCtor({ title, body: text || session }).show();
          osNotified = true;
        } catch (err) {
          log.warn?.(`[terminal-notify] OS notification failed: ${err.message}`);
        }
      }

      let webhookSent = false;
      const url = typeof readWebhookUrl === 'function' ? readWebhookUrl() : null;
      if (url && typeof fetchImpl === 'function') {
        try {
          const res = await fetchImpl(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ source: 'yaet-terminal', title, text, session, ts: new Date().toISOString() }),
          });
          webhookSent = !res || res.ok !== false;
        } catch (err) {
          log.warn?.(`[terminal-notify] webhook POST failed: ${err.message}`);
        }
      }
      return { ok: true, osNotified, webhookSent };
    },
  };
}

function initTerminalNotifyIpc(ipcMain, { log = console } = {}) {
  let NotificationCtor = null;
  try { NotificationCtor = require('electron').Notification; } catch { /* headless */ }
  const notifier = createTerminalNotifier({
    notificationCtor: NotificationCtor,
    fetchImpl: typeof fetch === 'function' ? fetch : null,
    readWebhookUrl: () => readWebhookUrlFromSettings(),
    log,
  });
  ipcMain.handle('terminal.notify', (_event, data) => notifier.notify(data));
  return notifier;
}

module.exports = { initTerminalNotifyIpc, createTerminalNotifier, readWebhookUrlFromSettings, sanitizePayload };
