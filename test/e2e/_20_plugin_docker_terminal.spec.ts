import { test, expect, _electron as electron, ElectronApplication, Page } from '@playwright/test';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execSync } from 'child_process';

/**
 * 20. External plugin end-to-end: Docker exec terminal (#306 D1 verification).
 *
 * The process runtime is the default now, so an external plugin backend runs in
 * its own child process. The unit suites prove the RPC surface; this spec proves
 * the *user path*: install a real external plugin, create its profile through
 * its own form element, open the tab and type into the container.
 *
 * It uses the actual ~/.yaet/plugins/docker-terminal (copied into a throwaway
 * YAET_HOME) and a real local docker socket, so a silent breakage of
 * terminalMap/sessionRegistry proxying shows up as "typed text never appears".
 */

const REPO = path.resolve(__dirname, '..', '..');
const PASSWORD = 'e2e-docker-terminal';

function dockerContainers(): string[] {
  try {
    const out = execSync('docker ps --format "{{.Names}}"', { encoding: 'utf8' }).trim();
    return out.split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

function runsShell(container: string, shell: string): boolean {
  try {
    execSync(`docker exec ${container} ${shell} -c true`, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Pick a container that can actually give us a shell, and the shell it has.
 * The alpine images in `test/integration` have no `/bin/bash`, and the plugin
 * defaults to it — a container without bash only proves the failure path.
 */
function pickTarget(): { container: string; shell: string } | null {
  const names = dockerContainers();
  for (const name of names) {
    if (runsShell(name, '/bin/bash')) return { container: name, shell: '/bin/bash' };
  }
  for (const name of names) {
    if (runsShell(name, '/bin/sh')) return { container: name, shell: '/bin/sh' };
  }
  return null;
}

function dockerTerminalFixture(): { plugin: boolean; docker: boolean } {
  const plugin = fs.existsSync(path.join(os.homedir(), '.yaet', 'plugins', 'docker-terminal'));
  let docker = false;
  try { execSync('docker ps', { stdio: 'ignore' }); docker = true; } catch {}
  return { plugin, docker };
}

function seedPluginHome(): { home: string; pluginSource: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yaet-e2e-docker-'));
  const pluginsDir = path.join(home, '.yaet', 'plugins');
  fs.mkdirSync(pluginsDir, { recursive: true });

  const pluginSource = path.join(os.homedir(), '.yaet', 'plugins', 'docker-terminal');
  const target = path.join(pluginsDir, 'docker-terminal');
  fs.cpSync(pluginSource, target, { recursive: true });

  // The loader refuses to hand out frontend code whose hash was never pinned
  // (that pin is what `plugins.enable` records at install time).
  const frontend = fs.readFileSync(path.join(target, 'frontend', 'index.js'), 'utf8');
  const codeHash = crypto.createHash('sha256').update(frontend, 'utf8').digest('hex');
  fs.writeFileSync(
    path.join(pluginsDir, 'enabled.json'),
    JSON.stringify({ 'docker-terminal': { enabled: true, codeHash } }, null, 2),
  );
  return { home, pluginSource };
}

let app: ElectronApplication;
let win: Page;
const appLog: string[] = [];
let home: string;
let container: string | null;

test.describe('20. External plugin: docker terminal over the process runtime', () => {
  test.beforeAll(async () => {
    const fixture = dockerTerminalFixture();
    test.skip(!fixture.plugin, 'external plugin docker-terminal is not installed in ~/.yaet/plugins');
    test.skip(!fixture.docker, 'docker is not available on this host');

    const seeded = seedPluginHome();
    home = seeded.home;

    app = await electron.launch({
      args: [path.join(REPO, 'back', 'src', 'host', 'electron', 'electronMain.e2e.js')],
      env: { ...process.env, NODE_ENV: 'e2e', YAET_HOME: home },
    });
    app.process().stdout?.on('data', (d) => appLog.push(String(d)));
    app.process().stderr?.on('data', (d) => appLog.push(String(d)));
    win = await app.firstWindow();
    win.on('console', (m) => appLog.push(`[renderer:${m.type()}] ${m.text()}`));
    win.on('pageerror', (e) => appLog.push(`[renderer:pageerror] ${e.message}`));
    await win.waitForLoadState('domcontentloaded');
  });

  test.afterAll(async () => {
    if (app) await app.close();
    if (home) fs.rmSync(home, { recursive: true, force: true });
  });

  test.beforeEach(async () => {
    await win.evaluate(async (pw) => {
      await (window as any).electronAPI.invoke('masterkey.save', pw);
    }, PASSWORD);
    await win.waitForTimeout(300);
  });

  test('opens a docker exec terminal from the external plugin and types into the container', async () => {
    const target = pickTarget();
    test.skip(!target, 'no running docker container with a shell to exec into');
    container = target!.container;

    // ── create a DOCKER_TERMINAL profile through the plugin's own form ──
    await win.locator('app-sidebar button[aria-label="Profiles"]').click();
    await expect(win.locator('app-profiles-menu .modal-container')).toBeVisible({ timeout: 5000 });
    await win.locator('app-profiles-menu button[aria-label="Add Profile"]').click();
    await expect(win.locator('app-profile-form input[formControlName="name"]')).toHaveValue('', { timeout: 5000 });

    await win.locator('app-profile-form input[formControlName="name"]').fill('DockerE2E');
    await win.locator('app-profile-form mat-select[formControlName="category"]').click();
    await win.locator('mat-option').filter({ hasText: /TERMINAL/i }).first().click();
    await win.waitForTimeout(200);

    await win.locator('app-profile-form mat-select[formControlName="profileType"]').click();
    const dockerOption = win.locator('mat-option').filter({ hasText: /DOCKER/i }).first();
    await expect(dockerOption).toBeVisible({ timeout: 5000 });
    await dockerOption.click();
    await win.waitForTimeout(300);

    // External plugin UI runs in a per-plugin `yaet-plugin://` frame (#289), so
    // the form element lives inside that iframe, never in the app document.
    const frame = win.frameLocator('app-profile-form iframe');
    const containerInput = frame.locator('docker-profile-form input#container');
    await expect(containerInput).toBeVisible({ timeout: 5000 });
    await containerInput.fill(container!);
    // The plugin defaults to /bin/bash; alpine containers only ship /bin/sh.
    if (target!.shell !== '/bin/bash') {
      await frame.locator('docker-profile-form input#command').fill(target!.shell);
    }

    await win.locator('app-profile-form .modal-footer button').filter({ hasText: 'Save' }).click();
    await win.waitForTimeout(500);

    // ── connect ──
    const profileButton = win.locator('app-profiles-menu .sidenav-content button').filter({ hasText: /DockerE2E/i });
    await expect(profileButton).toBeVisible({ timeout: 5000 });
    await profileButton.dblclick();

    await expect(win.locator('.mat-mdc-tab-labels .mat-mdc-tab')).toHaveCount(1, { timeout: 15000 });

    // ── type into the container ──
    const screen = win.locator('.xterm-screen');
    await expect(screen).toBeVisible({ timeout: 15000 });
    await screen.click();
    await win.waitForTimeout(2000); // let the exec stream attach

    // The prompt is proof the exec started: the container's hostname is its id,
    // not its name, so asserting on the name would fail on a working terminal.
    // (Do not instrument `window.electronAPI` here - contextBridge freezes it,
    // so wrapping `send`/`pluginRpcSend` silently does nothing.)
    const rows = win.locator('.xterm-rows');
    try {
      await expect.poll(async () => (await rows.innerText()).trim().length,
        { timeout: 15000, message: 'terminal never printed anything' }).toBeGreaterThan(0);
    } catch {
      const snack = await win.locator('mat-snack-bar-container').allInnerTexts().catch(() => []);
      fs.writeFileSync('/tmp/e2e-app.log', appLog.join('\n'));
      const all = appLog.join('\n').split('\n');
      const lines = all.filter((l) => /rpc|UNAVAILABLE|plugin|error|ERROR|docker|PluginSession/i.test(l) && !/resize|Resize/i.test(l)).slice(-40);
      const tail = lines.join('\n');
      throw new Error(`terminal printed nothing.\nsnackbar: ${JSON.stringify(snack)}\nmain-process log:\n${tail}`);
    }

    await win.keyboard.type('echo yaet-e2e-docker-ok');
    await win.keyboard.press('Enter');

    await expect(win.locator('.xterm-rows')).toContainText('yaet-e2e-docker-ok', { timeout: 20000 });
  });
});
