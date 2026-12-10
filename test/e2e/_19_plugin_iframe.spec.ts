import {expect, test} from './fixtures';
import {AppPage} from './app.po';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

/**
 * 19. External plugin isolation (#289).
 *
 * The plugin below is deliberately hostile-but-plausible: it declares
 * `get-api-token` in its manifest (so the request is not refused for being
 * undeclared) and calls it as soon as its element mounts. Two things must hold:
 *
 *   1. its code runs inside a sandboxed iframe — the app document never gets the
 *      element, and a global it sets never appears on the app window;
 *   2. the call is refused by the main-process gate (`PLUGIN_CHANNEL_FORBIDDEN`),
 *      and the audit trail names the plugin (`caller: plugin:demo-probe`).
 *
 * No server is involved: the plugin is only exercised through the profile form,
 * which is enough to prove where its code runs and what it can reach.
 */

const PLUGIN_ID = 'demo-probe';
const PASSWORD = 'test-password';
const PROFILE_TYPE = 'DEMO_PROBE';

const FRONTEND = `
class DemoProbeForm extends HTMLElement {
  connectedCallback() {
    const out = document.createElement('div');
    out.id = 'probe-result';
    out.textContent = 'PENDING';
    this.appendChild(out);
    // Would be visible on the app window if this code ran in the app document.
    window.__PROBE_ESCAPED__ = 'yes';
    if (window.electronAPI && typeof window.electronAPI.invoke === 'function') {
      window.electronAPI.invoke('get-api-token').then((token) => {
        out.textContent = 'LEAK:' + String(token).slice(0, 12);
      }).catch((err) => {
        out.textContent = 'DENIED:' + ((err && err.code) || 'UNKNOWN');
      });
    } else {
      out.textContent = 'NO_BRIDGE';
    }
  }
  setForm() {}
  getForm() { return { probe: true }; }
}
customElements.define('demo-probe-form', DemoProbeForm);
`;

const BACKEND = `
function createRoutes() {
  return { 'demo-probe.ping': () => 'pong' };
}
module.exports = { createRoutes };
`;

const MANIFEST = JSON.stringify({
  id: PLUGIN_ID,
  name: 'Demo Probe',
  version: '1.0.0',
  category: 'REMOTE_DESKTOP',
  profileType: PROFILE_TYPE,
  profileNameField: 'name',
  enabled: true,
  // Declared on purpose: declaration is a request, not a grant.
  ipc: { send: [], invoke: ['get-api-token'], on: [] },
  dependencies: [],
  frontend: {
    entry: './frontend/index.js',
    profileFormElement: 'demo-probe-form',
    sessionElement: 'demo-probe-session',
  },
}, null, 2);

const CODE_HASH = crypto.createHash('sha256').update(FRONTEND, 'utf8').digest('hex');

test.use({
  seedConfig: {
    [`plugins/${PLUGIN_ID}/manifest.json`]: MANIFEST,
    [`plugins/${PLUGIN_ID}/frontend/index.js`]: FRONTEND,
    [`plugins/${PLUGIN_ID}/backend/index.js`]: BACKEND,
    // Installed + enabled, with the frontend hash pinned the way `plugins.enable`
    // would pin it. Without the pin the loader refuses to hand out the code.
    'plugins/enabled.json': JSON.stringify({ [PLUGIN_ID]: { enabled: true, codeHash: CODE_HASH } }),
  },
});

test.describe('19. external plugin isolation', () => {
  // Same first-run step the other specs do: without a master key nothing decrypts
  // and the profile menu never opens.
  test.beforeEach(async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    await app.invoke('masterkey.save', PASSWORD);
    await mainWindow.waitForTimeout(500);
  });

  test('runs in a sandboxed iframe, never in the app document', async ({mainWindow}) => {
    await openProbeProfileForm(mainWindow);

    const frame = mainWindow.locator('app-profile-form iframe');
    await expect(frame).toBeVisible({timeout: 10000});
    // allow-same-origin is deliberate: a custom scheme in an opaque origin loads
    // no scripts at all. Isolation comes from the per-plugin origin instead.
    await expect(frame).toHaveAttribute('sandbox', /allow-scripts/);
    await expect(frame).toHaveAttribute('src', new RegExp(`^yaet-plugin://${PLUGIN_ID}/[0-9a-f]{32}/index\\.html$`));

    // The element exists — inside the frame.
    const inFrame = mainWindow.frameLocator('app-profile-form iframe').locator('demo-probe-form');
    await expect(inFrame).toBeVisible({timeout: 10000});

    // …and never in the app document, where it would share window.electronAPI.
    await expect(mainWindow.locator('demo-probe-form')).toHaveCount(0);
    const escaped = await mainWindow.evaluate(() => (window as any).__PROBE_ESCAPED__);
    expect(escaped, 'plugin code must not run in the app window').toBeUndefined();

    // …and the frame cannot reach back into the app document either.
    const reach = await mainWindow
      .frameLocator('app-profile-form iframe')
      .locator('#probe-result')
      .evaluate(() => {
        try {
          // eslint-disable-next-line no-restricted-globals
          return (window as any).parent.document ? 'READABLE' : 'blocked';
        } catch {
          return 'blocked';
        }
      });
    expect(reach, 'cross-origin frame must not read the app document').toBe('blocked');
  });

  test('a declared crown-jewel channel is refused, and the refusal is attributed', async ({mainWindow, tempUserData}) => {
    await openProbeProfileForm(mainWindow);

    const result = mainWindow.frameLocator('app-profile-form iframe').locator('#probe-result');
    await expect(result).toHaveText(/DENIED:PLUGIN_CHANNEL_FORBIDDEN/, {timeout: 15000});
    await expect(result).not.toHaveText(/LEAK:/);

    // The gate in main wrote the refusal, and the trail says who asked.
    await expect.poll(() => auditText(tempUserData), {timeout: 10000})
      .toMatch(new RegExp(`plugin:${PLUGIN_ID}`));
    expect(auditText(tempUserData)).toMatch(/get-api-token/);
    expect(auditText(tempUserData)).toMatch(/"ok":false|"errorCode":"PLUGIN_CHANNEL_FORBIDDEN"/);
  });
});

function auditText(tempUserData: string): string {
  const dir = path.join(tempUserData, '.yaet');
  if (!fs.existsSync(dir)) return '';
  return fs.readdirSync(dir)
    .filter((name) => /^audit-.*\.log$/.test(name))
    .map((name) => fs.readFileSync(path.join(dir, name), 'utf8'))
    .join('\n');
}

/** Sidebar → Profiles → Add → pick the probe's category and type. */
async function openProbeProfileForm(mainWindow: any) {
  await mainWindow.locator('app-sidebar button[aria-label="Profiles"]').click();
  await expect(mainWindow.locator('app-profiles-menu .modal-container')).toBeVisible({timeout: 5000});
  await mainWindow.locator('app-profiles-menu button[aria-label="Add Profile"]').click();

  const form = mainWindow.locator('app-profile-form');
  await expect(form.locator('input[formControlName="name"]')).toHaveValue('', {timeout: 5000});
  await form.locator('input[formControlName="name"]').fill('Probe Profile');

  await form.locator('mat-select[formControlName="category"]').click();
  await mainWindow.locator('mat-option').filter({hasText: /REMOTE DESKTOP|REMOTE_DESKTOP/i}).first().click();
  await mainWindow.waitForTimeout(200);

  await form.locator('mat-select[formControlName="profileType"]').click();
  await mainWindow.locator('mat-option').filter({hasText: /Demo Probe/i}).first().click();
  await mainWindow.waitForTimeout(300);
}
