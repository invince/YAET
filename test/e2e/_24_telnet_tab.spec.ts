import {expect, test} from './fixtures';
import {AppPage} from './app.po';
import {Page} from '@playwright/test';
import crypto from 'crypto';

/**
 * 24. Telnet tab end-to-end against the containerized telnetd (issue #306, bundled half).
 *
 * `_16_plugin_terminal.spec.ts` only covers the failure path (127.0.0.1:1 ⇒ an
 * "ERROR:" notification). The path that actually broke on 2026-12-05 ("tab is
 * all black") is the successful one: connect, xterm renders the real login
 * banner + shell prompt, typing and echoing round-trip. That needs a real
 * telnetd, so this spec drives the busybox telnetd container from the e2e overlay
 * (127.0.0.1:2323).
 *
 * Manual only (Electron + renderer + xterm, no CI containers):
 *
 *   docker compose -f test/integration/docker-compose.yml \
 *                  -f test/integration/docker-compose.e2e.yml up -d --build --wait telnetd
 *   YAET_E2E_TELNET_CONTAINER=1 xvfb-run -a npx playwright test test/e2e/_24_telnet_tab.spec.ts
 *   docker compose -f test/integration/docker-compose.yml -f test/integration/docker-compose.e2e.yml down -v
 *
 * The telnetd container is published on 127.0.0.1:2323 by
 * test/integration/docker-compose.e2e.yml because Electron runs on the host.
 * Credentials are the harness ones: tester / tester.
 *
 * Gated on YAET_E2E_TELNET_CONTAINER like _17 is gated on its flag: without the
 * container these cases are a permanent red that hides every real failure.
 */

const ENABLED = !!process.env.YAET_E2E_TELNET_CONTAINER;
const TELNET_HOST = '127.0.0.1';
const TELNET_PORT = process.env.YAET_E2E_TELNET_PORT || '2323';
const TELNET_USER = 'tester';
const TELNET_PASSWORD = 'tester';
const PASSWORD = 'test-password';

async function xtermText(mainWindow: Page): Promise<string> {
  return mainWindow.evaluate(() => {
    const root = document.querySelector('app-terminal')?.shadowRoot;
    if (!root) return '';
    return Array.from(root.querySelectorAll('.xterm-rows > div'))
      .map(row => row.textContent ?? '')
      .join('\n');
  });
}

async function waitForXterm(mainWindow: Page, needle: string | RegExp, timeout = 30000) {
  await expect.poll(() => xtermText(mainWindow), {timeout}).toMatch(needle);
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let at = haystack.indexOf(needle);
  while (at !== -1) {
    count += 1;
    at = haystack.indexOf(needle, at + needle.length);
  }
  return count;
}

async function createTelnetProfile(mainWindow: Page, name: string, port: string) {
  await mainWindow.locator('app-sidebar button[aria-label="Profiles"]').click();
  await expect(mainWindow.locator('app-profiles-menu .modal-container')).toBeVisible({timeout: 5000});

  await mainWindow.locator('app-profiles-menu button[aria-label="Add Profile"]').click();
  await expect(mainWindow.locator('app-profile-form input[formControlName="name"]')).toHaveValue('', {timeout: 5000});

  await mainWindow.locator('app-profile-form input[formControlName="name"]').fill(name);
  await mainWindow.locator('app-profile-form mat-select[formControlName="category"]').click();
  await mainWindow.locator('mat-option').filter({hasText: /TERMINAL/i}).first().click();
  await mainWindow.waitForTimeout(200);
  await mainWindow.locator('app-profile-form mat-select[formControlName="profileType"]').click();
  await mainWindow.locator('mat-option').filter({hasText: /TELNET/i}).first().click();
  await mainWindow.waitForTimeout(200);

  await mainWindow.locator('app-remote-terminal-profile-form input[formControlName="host"]').fill(TELNET_HOST);
  await mainWindow.locator('app-remote-terminal-profile-form input[formControlName="port"]').fill(port);
  await mainWindow.locator('app-remote-terminal-profile-form app-auth-form mat-radio-group[formControlName="authType"] input[type="radio"]').nth(1).click({force: true});
  await mainWindow.waitForTimeout(200);
  await mainWindow.locator('app-remote-terminal-profile-form app-auth-form input[formControlName="login"]').fill(TELNET_USER);
  await mainWindow.locator('app-remote-terminal-profile-form app-auth-form input[formControlName="password"]').fill(TELNET_PASSWORD);

  const saveBtn = mainWindow.locator('app-profile-form .modal-footer button').filter({hasText: 'Save'});
  await expect(saveBtn).toBeEnabled({timeout: 10000});
  await saveBtn.click();
  await mainWindow.waitForTimeout(500);
}

async function connectToTelnetd(mainWindow: Page, app: AppPage, name: string, port: string, opts: {waitForPrompt?: boolean} = {}) {
  await createTelnetProfile(mainWindow, name, port);

  const profileButton = mainWindow.locator('app-profiles-menu .sidenav-content button').filter({hasText: new RegExp(name, 'i')});
  await expect(profileButton).toBeVisible({timeout: 5000});
  // dblclick = connect (profiles-menu.component.html: (dblclick)="onTabConnect(profile)")
  await profileButton.dblclick();

  await expect(mainWindow.locator('.mat-mdc-tab-labels .mat-mdc-tab')).toHaveCount(1, {timeout: 10000});
  const xterm = mainWindow.locator('app-terminal .xterm');
  await expect(xterm).toBeVisible({timeout: 10000});

  // The login banner ("login: ") arrives first, then the real shell prompt —
  // the telnetd/login pair is configured without Motd/Banner, so the prompt is
  // the server's first shell output. Everything later is matched by a random
  // marker, so a stale buffer from a previous run can never satisfy it.
  // The negative path (nothing listening) skips the prompt wait on purpose.
  if (opts.waitForPrompt !== false) {
    await waitForXterm(mainWindow, /login:/i);
    await waitForXterm(mainWindow, /[$#]\s*$/m);
    await expect(mainWindow.locator('mat-snack-bar-container').filter({hasText: /ERROR/i})).toHaveCount(0);
  }

  await xterm.click();
  return xterm;
}

test.skip(!ENABLED, 'telnet container not started (see the compose command at the top of this file)');


test.describe('24. Telnet tab against the containerized telnetd', () => {

  test.beforeEach(async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    await app.invoke('masterkey.save', PASSWORD);
    await mainWindow.waitForTimeout(500);
  });

  test('connects, waits for the server login + shell prompt and echoes a random marker', async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    const marker = `E2E-${crypto.randomBytes(6).toString('hex')}`;
    const xterm = await connectToTelnetd(mainWindow, app, 'TelnetE2E', TELNET_PORT);

    await mainWindow.keyboard.type(`echo ${marker}`);
    await mainWindow.keyboard.press('Enter');

    // Twice: once as the local echo of the command line, once as the output
    // the server sent back. The marker is random, so a stale buffer from a
    // previous run can never satisfy it.
    await expect.poll(async () => countOccurrences(await xtermText(mainWindow), marker), {timeout: 30000})
      .toBeGreaterThanOrEqual(2);
    await expect(mainWindow.locator('mat-snack-bar-container').filter({hasText: /ERROR/i})).toHaveCount(0);
  });

  test('a refused connection surfaces an ERROR snackbar instead of a silent black tab', async ({mainWindow}) => {
    const app = new AppPage(mainWindow);
    // Nothing listens on 2324: the failure path must stay honest.
    const xterm = await connectToTelnetd(mainWindow, app, 'TelnetF2E', '2324', {waitForPrompt: false});
    await expect(mainWindow.locator('mat-snack-bar-container').filter({hasText: /ERROR/i})).toHaveCount(1, {timeout: 30000});
    await expect(xterm).toBeVisible();
  });
});
