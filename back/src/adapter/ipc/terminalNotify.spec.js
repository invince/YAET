const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createTerminalNotifier, readWebhookUrlFromSettings } = require('./terminalNotify');

test('shows an OS notification and posts the webhook payload', async () => {
  const shown = [];
  class FakeNotification {
    constructor(opts) { this.opts = opts; }
    show() { shown.push(this.opts); }
    static isSupported() { return true; }
  }
  const posts = [];
  const notifier = createTerminalNotifier({
    notificationCtor: FakeNotification,
    fetchImpl: async (url, init) => { posts.push({ url, init }); return { ok: true }; },
    readWebhookUrl: () => 'https://hooks.example.com/yaet',
    log: { warn() {} },
  });

  const result = await notifier.notify({ title: 'YAET — web', text: 'build done', session: 'web' });
  assert.deepEqual(result, { ok: true, osNotified: true, webhookSent: true });
  assert.equal(shown.length, 1);
  assert.equal(shown[0].body, 'build done');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, 'https://hooks.example.com/yaet');
  const body = JSON.parse(posts[0].init.body);
  assert.equal(body.source, 'yaet-terminal');
  assert.equal(body.text, 'build done');
});

test('no webhook URL configured means no POST, still ok', async () => {
  let called = false;
  const notifier = createTerminalNotifier({
    notificationCtor: null,
    fetchImpl: async () => { called = true; return { ok: true }; },
    readWebhookUrl: () => null,
    log: { warn() {} },
  });
  const result = await notifier.notify({ title: 't', text: 'x' });
  assert.equal(called, false);
  assert.deepEqual(result, { ok: true, osNotified: false, webhookSent: false });
});

test('webhook failure is swallowed into webhookSent:false', async () => {
  const notifier = createTerminalNotifier({
    notificationCtor: null,
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
    readWebhookUrl: () => 'http://127.0.0.1:9/hook',
    log: { warn() {} },
  });
  const result = await notifier.notify({ title: 't', text: 'x' });
  assert.equal(result.webhookSent, false);
});

test('readWebhookUrlFromSettings reads terminal.completionNotifyWebhookUrl only', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-notify-'));
  try {
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({
      terminal: { completionNotifyWebhookUrl: 'https://example.com/hook' },
    }));
    assert.equal(readWebhookUrlFromSettings(dir), 'https://example.com/hook');
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({}));
    assert.equal(readWebhookUrlFromSettings(dir), null);
    assert.equal(readWebhookUrlFromSettings(path.join(dir, 'missing')), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
