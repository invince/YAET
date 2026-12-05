import {expect, test} from './fixtures';
import {AppPage} from './app.po';

/**
 * 17. Remote desktop (VNC / RDP) against real containers (issue #285).
 *
 * Manual only: needs the desktop containers on loopback
 *
 *   docker compose -f test/integration/docker-compose.yml \
 *                  -f test/integration/docker-compose.e2e.yml up -d --build --wait vnc rdp
 *   YAET_E2E_DESKTOP_CONTAINERS=1 npx playwright test test/e2e/_17_remote_desktop.spec.ts
 *
 * Gated on that env var: CI and a plain `npx playwright test` have no x11vnc /
 * xrdp, so without the gate these two cases are a permanent red that hides
 * every real failure next to them.
 *
 * VNC  -> Xvfb + x11vnc on 127.0.0.1:15900 (no password)
 * RDP  -> xrdp + xorgxrdp on 127.0.0.1:13389 (tester / tester, real PAM login)
 *
 * The assertion is deliberately not a screenshot diff: the desktop is a solid
 * background with one big text line, so "at least one non-background pixel"
 * proves the framebuffer arrived without being flaky about fonts/AA.
 */

const PASSWORD = 'test-password';
const VNC_PORT = process.env.YAET_E2E_VNC_PORT || '15900';
const RDP_PORT = process.env.YAET_E2E_RDP_PORT || '13389';
const BG = [31, 58, 95]; // #1f3a5f, set by both container entrypoints

async function openProfiles(mainWindow: any) {
  await mainWindow.locator('app-sidebar button[aria-label="Profiles"]').click();
  await expect(mainWindow.locator('app-profiles-menu .modal-container')).toBeVisible({ timeout: 5000 });
}

async function addProfile(mainWindow: any, name: string, type: RegExp) {
  await mainWindow.locator('app-profiles-menu button[aria-label="Add Profile"]').click();
  await expect(mainWindow.locator('app-profile-form input[formControlName="name"]')).toHaveValue('', { timeout: 5000 });
  await mainWindow.locator('app-profile-form input[formControlName="name"]').fill(name);
  await mainWindow.locator('app-profile-form mat-select[formControlName="category"]').click();
  await mainWindow.locator('mat-option').filter({ hasText: /REMOTE DESKTOP/i }).first().click();
  await mainWindow.waitForTimeout(200);
  await mainWindow.locator('app-profile-form mat-select[formControlName="profileType"]').click();
  await mainWindow.locator('mat-option').filter({ hasText: type }).first().click();
  await mainWindow.waitForTimeout(200);
}

async function connectProfile(mainWindow: any, name: string) {
  const profileButton = mainWindow.locator('app-profiles-menu .sidenav-content button').filter({ hasText: new RegExp(name, 'i') });
  await expect(profileButton).toBeVisible({ timeout: 5000 });
  await profileButton.dblclick();
  await expect(mainWindow.locator('.mat-mdc-tab-labels .mat-mdc-tab')).toHaveCount(1, { timeout: 10000 });
}

async function sampleNonBackground(mainWindow: any, canvasSelector: string): Promise<{ ready: boolean; nonBg: number; width: number; height: number }> {
  return mainWindow.locator(canvasSelector).evaluate((canvas: HTMLCanvasElement) => {
    const ctx = canvas.getContext('2d');
    if (!ctx || canvas.width === 0 || canvas.height === 0) return { ready: false, nonBg: 0, width: canvas.width, height: canvas.height };
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const bg = [31, 58, 95];
    let nonBg = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] === 0) continue;
      const distance = Math.abs(data[i] - bg[0]) + Math.abs(data[i + 1] - bg[1]) + Math.abs(data[i + 2] - bg[2]);
      if (distance > 60) nonBg++;
    }
    return { ready: true, nonBg, width: canvas.width, height: canvas.height };
  });
}

/**
 * Wait until the canvas has at least one pixel that is neither transparent nor
 * the background colour (the framebuffer arrived and was decoded).
 */
async function expectDesktopPixels(mainWindow: any, canvasSelector: string) {
  await expect(mainWindow.locator(canvasSelector)).toBeVisible({ timeout: 20000 });

  await expect.poll(async () => (await sampleNonBackground(mainWindow, canvasSelector)).nonBg, {
    timeout: 30000,
    message: `${canvasSelector} never painted a non-background pixel`,
  }).toBeGreaterThan(0);
}

// No containers on CI or on a bare checkout — skip instead of red.
test.skip(!process.env.YAET_E2E_DESKTOP_CONTAINERS,
  'desktop containers not started (see the compose command at the top of this file)');

test.describe('17. Remote desktop over real containers', () => {

  test.beforeEach(async ({ mainWindow }) => {
    const app = new AppPage(mainWindow);
    await app.invoke('masterkey.save', PASSWORD);
    await mainWindow.waitForTimeout(500);
  });

  test('VNC: connects to x11vnc and paints a framebuffer', async ({ mainWindow }) => {
    await openProfiles(mainWindow);
    await addProfile(mainWindow, 'VncE2E', /VNC/i);

    await mainWindow.locator('app-vnc-profile-form input[formControlName="host"]').fill('127.0.0.1');
    await mainWindow.locator('app-vnc-profile-form input[formControlName="port"]').fill(VNC_PORT);
    // x11vnc runs -nopw: pick N/A (the form defaults to login, which needs a password).
    await mainWindow.locator('app-vnc-profile-form app-auth-form mat-radio-group[formControlName="authType"] input[type="radio"]').nth(0).click({ force: true });
    await mainWindow.waitForTimeout(200);
    await mainWindow.locator('app-profile-form .modal-footer button').filter({ hasText: 'Save' }).click();
    await mainWindow.waitForTimeout(500);

    await connectProfile(mainWindow, 'VncE2E');

    // The session renders "ERROR: …" instead of a canvas when the bridge dies.
    await expect(mainWindow.locator('app-vnc')).toBeVisible({ timeout: 10000 });
    await expectDesktopPixels(mainWindow, 'app-vnc canvas');
    await expect(mainWindow.locator('mat-snack-bar-container').filter({ hasText: /ERROR/i })).toHaveCount(0);
  });

  test('RDP: real login to xrdp and paints a framebuffer', async ({ mainWindow }) => {
    await openProfiles(mainWindow);
    await addProfile(mainWindow, 'RdpE2E', /RDP/i);

    await mainWindow.locator('app-rdp-profile-form input[formControlName="host"]').fill('127.0.0.1');
    await mainWindow.locator('app-rdp-profile-form input[formControlName="port"]').fill(RDP_PORT);
    await mainWindow.locator('app-rdp-profile-form app-auth-form mat-radio-group[formControlName="authType"] input[type="radio"]').nth(1).click({ force: true });
    await mainWindow.waitForTimeout(200);
    await mainWindow.locator('app-rdp-profile-form app-auth-form input[formControlName="login"]').fill('tester');
    await mainWindow.locator('app-rdp-profile-form app-auth-form input[formControlName="password"]').fill('tester');
    await mainWindow.locator('app-profile-form .modal-footer button').filter({ hasText: 'Save' }).click();
    await mainWindow.waitForTimeout(500);

    await connectProfile(mainWindow, 'RdpE2E');

    await expect(mainWindow.locator('app-rdp')).toBeVisible({ timeout: 10000 });
    await expectDesktopPixels(mainWindow, 'app-rdp canvas');
    await expect(mainWindow.locator('mat-snack-bar-container').filter({ hasText: /ERROR/i })).toHaveCount(0);
  });
});
