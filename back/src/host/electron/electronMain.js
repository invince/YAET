const path = require("path");
const fs = require("fs");

// e2e (and a second instance for debugging) may move the local API off the
// default port: a running YAET already owns 13012, and a second app that cannot
// bind would silently talk to the first one's token (403 everywhere). The
// renderer gets this value through `additionalArguments` (see preload.js).
const API_PORT = Number(process.env.YAET_API_PORT) || 13012;

// ── CLI mode: headless commands without Electron GUI ───────────────────
// Must run before any Electron/GUI requires: Windows --mcp/--acp/--cli never
// needs them, and a missing optional dep must not block headless entry.
// Packaged app entry point (back/src/adapter/cli/ ships inside the asar):
//   YetAnotherElectronTerm.AppImage --cli doctor
//   YetAnotherElectronTerm.AppImage --cli cloud download
//   YetAnotherElectronTerm.AppImage --cli masterkey set
// CLI subcommands never need Electron at all, and running them inside the
// Chromium process is a trap on servers: with no display Chromium aborts with
// "Missing X server or $DISPLAY", and even with the headless platform it quits
// as soon as the entry module returns, killing any in-flight network call
// (`upgrade --check` printed the first two lines and died). As root it cannot
// even start without --no-sandbox. So re-exec the same binary as pure Node
// with stdio inherited — no Chromium, no sandbox, no display, real Node event
// loop. Same trick the Windows --mcp path uses.
// Chromium switches users add to make Electron start on a server (root needs
// --no-sandbox, headless boxes pass --ozone-platform=headless) mean nothing to
// a pure-Node subcommand, and its own parser would reject them.
const ELECTRON_SWITCH =
  /^--(no-sandbox|no-zygote|disable-gpu|disable-software-rasterizer|disable-dev-shm-usage|disable-logging|in-process-gpu|headless|ozone-platform(-\w+)?)(=\S*)?$/;

function stripElectronSwitches(argv) {
  return argv.filter((a) => !ELECTRON_SWITCH.test(a));
}

function runCliAsNode(argv) {
  const args = stripElectronSwitches(argv);
  if (process.env.YAET_CLI_NODE === '1') {
    const { runCommand } = require('../../adapter/cli');
    runCommand(args);
    return;
  }
  const { spawnSync } = require('child_process');
  const cli = path.join(__dirname, '..', '..', 'adapter', 'cli', 'index.js');
  const res = spawnSync(process.execPath, [cli, ...args], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', YAET_CLI_NODE: '1' },
    stdio: 'inherit',
    windowsHide: true,
  });
  if (res.error) {
    // fall back to in-process execution if the re-exec is not possible
    const { runCommand } = require('../../adapter/cli');
    runCommand(args);
    return;
  }
  process.exit(res.status === null ? 1 : res.status);
}

if (process.argv.includes('--cli')) {
  runCliAsNode(process.argv.slice(process.argv.indexOf('--cli') + 1));
  return; // skip all Electron GUI initialization
}
// Bare subcommand form: `AppImage doctor`, `AppImage cloud download`, …
// (same as `--cli …`, just shorter). Only the first positional token counts,
// so normal GUI launches (no positional args) are unaffected.
{
  const isPathToken = (a) => a === '.' || a.startsWith('/') || a.startsWith('./') || a.startsWith('../');
  const firstPositional = process.argv.slice(1).find((a) => !isPathToken(a) && !a.startsWith('-'));
  if (['masterkey', 'cloud', 'doctor', 'upgrade'].includes(firstPositional)) {
    runCliAsNode(process.argv.slice(process.argv.indexOf(firstPositional)));
    return; // skip all Electron GUI initialization
  }
}
// ── End CLI mode ─────────────────────────────────────────────────────────
// ── MCP mode: run standalone MCP server without Electron GUI ────────────
// Packaged app entry point (back/src/adapter/cli/ ships inside the asar, so the
// installed binary handles this directly — no wrapper script needed):
//   YetAnotherElectronTerm.AppImage --mcp   (or: electron . --mcp in dev)
//
// Windows: the packaged .exe is a GUI-subsystem process — process.stdin
// never delivers data (readline sits forever, 0 responses). Re-exec the
// same binary as pure Node (ELECTRON_RUN_AS_NODE=1) with stdio inherited;
// the child has a working stdin and loads back/src/adapter/cli/ from the asar.
if (process.argv.includes('--mcp') || process.argv.slice(1).includes('mcp')) {
  if (process.platform === 'win32' && process.env.ELECTRON_RUN_AS_NODE !== '1') {
    const { spawn } = require('child_process');
    const cli = path.join(__dirname, '..', '..', 'adapter', 'cli', 'index.js');
    const child = spawn(process.execPath, [cli, 'mcp'], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: 'inherit',
      windowsHide: true,
    });
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      process.on(sig, () => { if (!child.killed) child.kill(sig); });
    }
    child.on('error', (err) => {
      console.error('MCP re-exec failed: ' + err.message);
      process.exit(1);
    });
    child.on('exit', (code, signal) => {
      process.exit(code != null ? code : (signal ? 1 : 0));
    });
    return; // parent only proxies until the child exits
  }

  // Everything else goes through the same entry point the Windows branch
  // re-execs: `adapter/cli` -> `adapter/mcp/index`, which bootstraps the plugin
  // connectors and loads `policy.json`. This block used to spin up its own
  // MCP server plus `registerAll()`, and that copy silently drifted: it never
  // loaded the policy store, so on Linux and macOS the shipped binary ran agent
  // tool calls with the builtin rule table only — `~/.yaet/policy.json` was
  // honoured by the GUI and by ACP and ignored here. One startup path, or the
  // next change to the MCP bootstrap lands in one of them and not the other.
  const { runCommand } = require('../../adapter/cli');
  runCommand(['mcp']);
  return; // skip all Electron GUI initialization
}
// ── End MCP mode ───────────────────────────────────────────────────────

// ── ACP mode: run standalone ACP server without Electron GUI ────────────
// Packaged app entry point (back/src/adapter/cli/ ships inside the asar, so the
// installed binary handles this directly — no wrapper script needed):
//   YetAnotherElectronTerm.AppImage --acp   (or: electron . --acp in dev)
//
// Mirrors the MCP entry point above (same Windows re-exec story, same CLI
// subcommand) so packaged installs can serve ACP clients too — before this,
// only the source entry (`npm run acp`) existed for ACP.
if (process.argv.includes('--acp') || process.argv.slice(1).includes('acp')) {
  if (process.platform === 'win32' && process.env.ELECTRON_RUN_AS_NODE !== '1') {
    const { spawn } = require('child_process');
    const cli = path.join(__dirname, '..', '..', 'adapter', 'cli', 'index.js');
    const child = spawn(process.execPath, [cli, 'acp'], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: 'inherit',
      windowsHide: true,
    });
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
      process.on(sig, () => { if (!child.killed) child.kill(sig); });
    }
    child.on('error', (err) => {
      console.error('ACP re-exec failed: ' + err.message);
      process.exit(1);
    });
    child.on('exit', (code, signal) => {
      process.exit(code != null ? code : (signal ? 1 : 0));
    });
    return; // parent only proxies until the child exits
  }

  const { runCommand } = require('../../adapter/cli');
  runCommand(['acp']);
  return; // skip all Electron GUI initialization
}
// ── End ACP mode ───────────────────────────────────────────────────────

const { app, globalShortcut, BrowserWindow, Tray, ipcMain, dialog, nativeImage, utilityProcess } = require('electron');

const { createMenu } = require('./ui/menu');
const { ConfigService, APP_CONFIG_PATH, SETTINGS_JSON, PROFILES_JSON, SECRETS_JSON, CLOUD_JSON, PROXIES_JSON, TUNNELS_JSON } = require("../../runtime/services/configService");
const { ProxyService } = require('../../runtime/services/proxyService');
const { KnownHostsService } = require('../../runtime/services/knownHostsService');
const { RdpKnownHostsService } = require('../../runtime/services/rdpKnownHostsService');
const { initConfigFilesIpcHandler } = require('../../adapter/ipc/configFiles');
const { initTerminalIpcHandler } = require('../../adapter/ipc/terminal/terminalHandler');
const { initCloudIpcHandler } = require('../../adapter/ipc/cloud');
const { initSettingBackupIpcHandler } = require('../../adapter/ipc/settingBackup');
const { initSecurityIpcHandler, decrypt, encrypt } = require('../../adapter/ipc/security');
const { initClipboard } = require('../../adapter/ipc/clipboard');
const { initCustomSessionHandler } = require("../../adapter/ipc/customSession");

const { initAutoUpdater } = require("../../adapter/ipc/autoUpdater");
const { initBackend } = require("../../adapter/ipc/backend");
const { initLocalFileHandler } = require("../../adapter/ipc/localFile");
const { initTunnelsIpcHandler } = require("../../adapter/ipc/tunnels");
const { initPolicyIpcHandler } = require("../../adapter/ipc/policy");
const { initKnownHostsIpcHandler } = require("../../adapter/ipc/knownHosts");
const { initPluginHandler } = require("../../adapter/ipc/pluginHandler");
const { initPluginRpc } = require("../../adapter/ipc/pluginRpc");
const { registerPluginScheme, initPluginProtocol } = require("../../adapter/protocol/pluginProtocol");

// Privileged schemes must be declared before the app is ready, otherwise
// protocol.handle() cannot serve them (and the frame silently fails to load).
registerPluginScheme();

let tray;
let expressApp;
let apiServer;
let mainWindow;
let terminalMap = new Map();

let initialized = false;
let lastSettings = null;
/**
 * Retained copy of the boot-time config failure. The `error` push below is sent
 * once, at did-finish-load; a renderer whose IPC listener is registered later
 * (Angular services are lazy) never sees it and the failure stays silent. The
 * renderer pulls this instead (see `app.startup-error` in preload.js), so a slow
 * boot still surfaces the error.
 */
let lastStartupError = null;
/**
 * Resolves once the boot-time settings load has settled (success or failure).
 * A renderer that pulls `app.startup-error` before that point waits on this
 * instead of getting a premature `null` — that race is why the one-shot `error`
 * push alone was unreliable: push can arrive before the listener exists, and a
 * pull can arrive before the error does.
 */
let settingsSettledResolve = () => {};
const settingsSettled = new Promise(resolve => { settingsSettledResolve = resolve; });
let allProxies = null;
let allSecrets = null;
let runtime = null;
let sessionRegistry = null;
let pluginManager = null;
let platform = null;

const log = require("electron-log")
// C1: live terminal recording. One registry for local PTYs, plugin terminals
// and the renderer's input/resize, so every terminal type records the same
// byte stream the user sees.
const sessionRecorder = new (require('../../runtime/session/sessionRecorder').SessionRecorderRegistry)({
  dir: () => require('path').join(getAppConfigPath(), 'recordings'),
  log,
});
const configService = new ConfigService(log);
const { initCommonIpc } = require("../../adapter/ipc/commonIpc");
const { installIpcAudit } = require("../../runtime/execution/entries/ipc");
const { initAcpClientIpcHandler } = require("../../adapter/ipc/ai/acpClient");
const { initAiIpcHandler, initAiChatIpcHandler, initAiToolsIpcHandler } = require("../../adapter/ipc/ai/aiChat");
const { initLocalTerminalIpcHandler } = require("../../adapter/ipc/terminal/localHandler");

const { RuntimeAPI } = require("../../runtime/core/runtimeAPI");
const { SessionRegistry } = require("../../runtime/core/sessionRegistry");
const { ApprovalQueue } = require("../../runtime/policy/approvalQueue");
const { GrantStore } = require("../../runtime/policy/grants");
const { PolicyStore } = require("../../runtime/policy/policyConfig");
const { getAppConfigPath, getKeytarIdentity } = require("../../runtime/services/envConfig");
const { loadMigrated } = require("../../runtime/ops/config");
const { createElectronPlatform } = require("./platform/electron");

const logPath = path.join(app.getPath('userData'), 'logs/main.log');
console.log(logPath);
log.transports.file.resolvePathFn = () => logPath;
log.transports.file.level = "debug"



app.on('ready', () => {

  log.info("Starting yaet app");
  // Dev/debug visibility: confirm which data dir + keyring identity is active
  // (production ~/.yaet vs. isolated ~/.yaet-debug, see envConfig.js).
  { const kid = getKeytarIdentity(); log.info(`Config dir: ${getAppConfigPath()} | keytar service: ${kid.service}`); }

  platform = createElectronPlatform({ logger: log });
  const isDev = process.env.NODE_ENV === 'development';

  // --headless (e2e via playwright): Chromium's flag does not hide BrowserWindow,
  // so create the window hidden to keep tests from popping up on the desktop.
  const isHeadless = process.argv.includes('--headless');

  const trayIconPath = __dirname + '/assets/icons/app-icon.png';
  if (process.platform === 'darwin') {
    const icon = nativeImage.createFromPath(trayIconPath);
    tray = new Tray(icon.resize({ width: 22, height: 22 }));
  } else {
    tray = new Tray(trayIconPath);
  }
  tray.setToolTip('Yet Another Electron Terminal');

  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    show: !isHeadless,
    backgroundColor: '#1e1e1e',
    icon: __dirname + '/assets/icons/app-icon.png',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false, // NoNewPrivs 会继承进 node-pty 导致终端里 sudo 不可用，保持关闭
      enableRemoteModule: false,
      enableBlinkFeatures: 'Accelerated2dCanvas',
      preload: path.join(__dirname, 'preload.js'),
      // The renderer builds the /api URLs itself, so it has to know the port.
      additionalArguments: [`--yaet-api-port=${API_PORT}`],
    },
  });


  if (isDev) {
    log.info("We use Dev Mode");
    mainWindow.loadURL(`http://localhost:4200`)
      .then(r => log.log("Frontend loaded"));
  } else {
    mainWindow.setMenu(null); // Disable the menu bar in production
    mainWindow.loadFile(path.join(__dirname, '../../../../dist/yet-another-electron-term/browser/index.html'))
      .then(r => log.log("Frontend loaded"));
  }

  if (!fs.existsSync(APP_CONFIG_PATH)) {
    fs.mkdirSync(APP_CONFIG_PATH);
  }

  // ── First-launch: offer to install example external plugins ──────────────
  const pluginsDir = path.join(APP_CONFIG_PATH, 'plugins');
  const examplesInstalledFlag = path.join(APP_CONFIG_PATH, '.examples-installed');

  if (!fs.existsSync(examplesInstalledFlag) && !fs.existsSync(pluginsDir)) {
    const srcDir = path.join(app.getAppPath(), 'ext-plugins-example');
    if (fs.existsSync(srcDir)) {
      dialog.showMessageBox({
        type: 'question',
        title: 'Example Plugins',
        message: 'Would you like to install example external plugins?\n\n' +
                 '  • SPICE Remote Desktop\n' +
                 '  • WebDAV File Explorer\n\n' +
                 'They will be installed to ~/.yaet/plugins/',
        buttons: ['Install', 'Skip'],
        defaultId: 0,
      }).then((result) => {
        if (result.response === 0) {
          copyExamplePlugins(srcDir, pluginsDir, log);
        }
        fs.writeFileSync(examplesInstalledFlag, new Date().toISOString());
      });
    }
  }

  // ── Phase 1: Discover plugins and write merged manifest for preload.js ──
  pluginManager = initPluginHandler(log, platform, {
    utilityProcess,
    getWebContents: () => mainWindow && mainWindow.webContents,
  });

  runtime = new RuntimeAPI(log, { platform });
  runtime.setSecretRepo(() => allSecrets);
  runtime.setProxyRepo(() => allProxies);
  // Declarative policy lives outside settings.json (the renderer rewrites it).
  // Changes to policy.json take effect on restart.
  runtime.policyStore = new PolicyStore({ configService, log });
  runtime.policyStore.load().catch((err) => log.error(`Policy load failed: ${err.message}`));

  initHandlerBeforeSettingLoad();

  // ── Phase 2: Load plugin backends (after sessionRegistry is created) ────
  // Note: ipcMain is NOT passed directly — plugins get a restricted wrapper
  // that only allows registering handlers for declared channels (P0-S4 fix).
  const loaded = pluginManager.loadAll({
    logger: log,
    platform,
    terminalMap,
    sessionRegistry: () => sessionRegistry,
    sessionRecorder: () => sessionRecorder,
    runtimeAPI: () => runtime,
    proxyService: () => allProxies,
    // Capability injection, not a repo getter: plugins must not require
    // runtime/services/** (2027 layering rule, GitHub #271 / #272 / #273).
    proxyTunnel: (l) => new ProxyService(l || log),
    knownHostsService: (l) => new KnownHostsService(l || log),
    // RDP certificate pins (#329): the plugin child cannot write the config
    // dir under the permission model, so main owns rdp_known_hosts.json.
    rdpKnownHostsService: (l) => new RdpKnownHostsService(l || log),
    secretService: () => allSecrets,
    expressApp: () => expressApp,
    settings: () => lastSettings,
  });
  if (loaded && typeof loaded.then === 'function') {
    loaded.then(() => log.info('[pluginRuntime] external plugins prepared (lazy)'))
      .catch((err) => log.error(`[pluginRuntime] startup failed: ${err && err.message}`));
  }

  // External plugins reach main through this one gate, never through
  // window.electronAPI (#289). Installed after the backends so the channels they
  // registered are in the index, and after installIpcAudit so each forwarded call
  // is recorded with caller: plugin:<id>.
  initPluginRpc(ipcMain, { log, onDeny: (d) => require("../../runtime/audit/auditLog").recordCapabilityDeny(d) });
  // Plugin frontends are served from yaet-plugin://<id>/<token>/… — a real origin
  // per plugin, because srcdoc inherits the app CSP and its inline scripts are
  // blocked. Needs `frame-src 'self' yaet-plugin:` in index.html.
  initPluginProtocol({ pluginManager, log, ipcMain });

  // Ensure `load` runs on every page reload
  mainWindow.webContents.on('did-finish-load', async () => {
    // Upgrade on-disk schemas before anything reads them. Idempotent: a file
    // already at CONFIG_SCHEMA_VERSION is left untouched.
    await migrateConfigsOnStartup();

    configService.load(PROFILES_JSON, true)
      .then(r => { mainWindow.webContents.send("profiles.loaded", r); log.info(PROFILES_JSON + " loaded, event sent"); })
      .catch(log.error);

    reloadSecrets();

    configService.load(CLOUD_JSON, true)
      .then(r => { mainWindow.webContents.send("cloud.loaded", r); log.info(CLOUD_JSON + " loaded, event sent"); })
      .catch(log.error);

    reloadProxies();

    configService.load(TUNNELS_JSON, true)
      .then(r => { mainWindow.webContents.send("tunnels.loaded", r); log.info(TUNNELS_JSON + " loaded, event sent"); })
      .catch(log.error);

    configService.load(SETTINGS_JSON, false)
      .then(settings => {
        mainWindow.webContents.send("settings.loaded", settings);
        lastSettings = settings;
        lastStartupError = null;
        initHandlerAfterSettingLoad(settings);
        settingsSettledResolve();
      })
      .catch(err => {
        log.error('Error loading ' + SETTINGS_JSON, err);
        lastSettings = undefined;
        lastStartupError = {
          category: 'settings',
          error: `Failed to load settings: ${err.message || err}`,
        };
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send("error", lastStartupError);
          // Fall back to defaults so the app still boots.
          mainWindow.webContents.send("settings.loaded", null);
        }
        initHandlerAfterSettingLoad(undefined);
        settingsSettledResolve();
      });

  });
});

function initHandlerBeforeSettingLoad() {

  // Must run before the first handler is registered: it wraps the registration
  // methods, so a handler registered above this line would go unaudited.
  installIpcAudit({ ipcMain, log });

  initCommonIpc(log);

  expressApp = initBackend(log);

  initConfigFilesIpcHandler(log, mainWindow, reloadProxies, reloadSecrets,
    (settings) => {
      lastSettings = settings;
      // One-way migration of settings.ai.safetyRules into policy.json.
      runtime.policyStore.load({ safetyRules: settings?.ai?.safetyRules })
        .catch((err) => log.error(`Policy migration failed: ${err.message}`));
    });
  initCloudIpcHandler(log, () => allProxies, () => allSecrets);
  initSettingBackupIpcHandler(log, mainWindow);
  initSecurityIpcHandler(log, platform);
  initTerminalIpcHandler(log, terminalMap, sessionRecorder);
  require("../../adapter/ipc/sessionRecord").initSessionRecordIpc(ipcMain, sessionRecorder, () => lastSettings);



  initClipboard(log, mainWindow);
  initCustomSessionHandler(log);
  initAcpClientIpcHandler(log);
  initAiIpcHandler(log);
  initAiChatIpcHandler(log, () => lastSettings);

  sessionRegistry = new SessionRegistry({ maxBufferLines: 50 });
  runtime.sessionRegistry = sessionRegistry;

  // One queue for every approval (AI tools + public tunnel connections).
  // Grants persist across restarts in policy.grants.json.
  runtime.grantStore = new GrantStore({ configService, log });
  runtime.grantStore.load().catch((err) => log.warn(`Grants load failed: ${err.message}`));
  runtime.approvalQueue = new ApprovalQueue({ log, grantStore: runtime.grantStore });
  const sendApproval = (channel, payload) => {
    try {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(channel, payload);
      }
    } catch (err) {
      log.warn(`approval ${channel} send failed: ${err.message}`);
    }
  };
  runtime.approvalQueue.on('pending', (event) => {
    const payload = event.kind === 'tool'
      ? { ...event, preview: _getApprovalPreview(event.toolName, event.args) }
      : event;
    // ai.command-pending is a one-release compatibility alias.
    if (event.kind === 'tool') sendApproval('ai.command-pending', payload);
    sendApproval('policy.approval-pending', payload);
  });
  runtime.approvalQueue.on('approved', (event) => {
    sendApproval('policy.approval-approved', event);
    if (event.kind === 'tool') sendApproval('ai.command-approved', event);
  });
  runtime.approvalQueue.on('rejected', (event) => {
    sendApproval('policy.approval-rejected', event);
    if (event.kind === 'tool') sendApproval('ai.command-rejected', event);
  });

  ipcMain.on('policy.approval-approved', (_event, data = {}) => {
    runtime.approvalQueue?.approve(data.requestId, { trustSource: !!data.trustSource });
  });
  ipcMain.on('policy.approval-rejected', (_event, data = {}) => {
    runtime.approvalQueue?.reject(data.requestId, data.reason);
  });
  // One-release aliases for renderers that still speak the old channels.
  ipcMain.on('ai.command-approved', (_event, { requestId } = {}) => {
    runtime.approvalQueue?.approve(requestId);
  });
  ipcMain.on('ai.command-rejected', (_event, { requestId } = {}) => {
    runtime.approvalQueue?.reject(requestId);
  });

  initAiToolsIpcHandler(log, runtime, () => lastSettings);

  initTunnelsIpcHandler(log, runtime, mainWindow);

  initPolicyIpcHandler(log, runtime);

  initKnownHostsIpcHandler(log, mainWindow);

  // Command-completion notifications (roadmap C3): OS notification + webhook
  // POST happen in main because the renderer CSP forbids arbitrary connects.
  require("../../adapter/ipc/terminalNotify").initTerminalNotifyIpc(ipcMain, { log });

  initLocalFileHandler(log, mainWindow);

  // Allow renderer to check if settings were already loaded before its listener registered
  ipcMain.handle('settings.get', () => lastSettings);

  // Same reason, for the failure side: the one-shot `error` push can land before
  // the renderer has a listener, so it also pulls whatever the boot hit.
  // Answers after the boot-time load has settled, so an early pull gets the
  // real answer instead of a premature null (see settingsSettled).
  ipcMain.handle('app.startup-error', async () => {
    await settingsSettled;
    return lastStartupError;
  });

  // Start API — P0-S2: loopback only. LAN neighbors must never reach it
  // (middleware asserts this too, but don't even listen publicly).
  // Retry on EADDRINUSE: e2e (and dev restarts) relaunch the app in quick
  // succession; the predecessor's socket may still be draining. Without a
  // retry the new app would run serverless while the dying predecessor
  // still answers with its own per-launch token (flaky 403s).
  // e2e (and a second instance for debugging) may move the local API off the
  // default port: a running YAET already owns 13012, and a second app that
  // cannot bind would silently talk to the first one's token (403 everywhere).
  const API_HOST = '127.0.0.1';
  function listenApi(attempt = 1) {
    apiServer = expressApp.listen(API_PORT, API_HOST, () => log.info(`API listening on ${API_HOST}:${API_PORT}`));
    // Don't let the loopback socket keep the process alive on quit.
    if (typeof apiServer.unref === 'function') apiServer.unref();
    apiServer.on('error', (err) => {
      if (err && err.code === 'EADDRINUSE' && attempt < 20) {
        log.warn(`API port busy, retrying (${attempt}/20)...`);
        setTimeout(() => listenApi(attempt + 1), 500);
      } else {
        log.error('Failed to start API server:', err && err.message);
      }
    });
  }
  listenApi();
}


function initHandlerAfterSettingLoad(settings) {
  if (!initialized) {
    const autoUpdate = settings?.general?.autoUpdate;
    if (autoUpdate) {
      initAutoUpdater(log, settings, () => allProxies, () => allSecrets, () => lastSettings);
    }
    initLocalTerminalIpcHandler(settings, log, terminalMap, sessionRegistry, sessionRecorder);
    initialized = true;
  }

  const maxLines = settings?.ai?.contextMaxLines;
  if (maxLines && sessionRegistry) {
    sessionRegistry.maxBufferLines = maxLines;
    log.info(`SessionRegistry maxBufferLines set to ${maxLines}`);
  }
}

app.on('window-all-closed', () => {
  terminalMap.forEach((term) => {
    if (typeof term.close === 'function') {
      term.close();
    }
  });

  app.quit();
});

app.on('will-quit', () => {
  // Plugin backends live in their own processes now (#310); they do not die with
  // the app unless we stop them.
  try {
    if (pluginManager && typeof pluginManager.stopAll === 'function') {
      pluginManager.stopAll().catch(() => {});
    }
  } catch { /* shutting down anyway */ }
  globalShortcut.unregisterAll(); // Clean up on app exit
  try {
    if (apiServer && typeof apiServer.close === 'function') apiServer.close();
  } catch (_) { /* already closed */ }
  apiServer = undefined;
});

process.on('uncaughtException', (error) => {
  log.error('Uncaught Exception:', error);

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('error', {
      category: 'exception',
      error: `Uncaught Exception: ${error.message}`
    });
  }
});





/**
 * Bring every config file up to the current schema version before the first
 * read of this launch (§4). Plaintext stores migrate in place; encrypted ones
 * are decrypted, migrated and re-encrypted through the same master key.
 * Failures are logged and skipped — a broken file must not stop the app from
 * booting, and a file that cannot be decrypted is left byte-for-byte alone.
 */
async function migrateConfigsOnStartup() {
  try {
    await loadMigrated(configService, SETTINGS_JSON, { log });
  } catch (err) {
    log.warn(`settings.json: schema migration skipped (${err.message})`);
  }

  const keyring = platform ? platform.keyring : undefined;
  for (const file of [PROFILES_JSON, SECRETS_JSON, CLOUD_JSON, PROXIES_JSON, TUNNELS_JSON]) {
    try {
      await loadMigrated(configService, file, {
        encrypted: true,
        decrypt: (ciphertext) => decrypt(ciphertext, keyring),
        encrypt: (plaintext) => encrypt(plaintext, keyring),
        log,
      });
    } catch (err) {
      log.warn(`${file}: schema migration skipped (${err.message})`);
    }
  }
}

function reloadSecrets() {
  return configService.load(SECRETS_JSON, true)
    .then(r => {
      mainWindow.webContents.send("secrets.loaded", r);
      log.info(SECRETS_JSON + " loaded, event sent");
      return decrypt(r, platform ? platform.keyring : undefined);
    })
    .then(decrypted => {
      allSecrets = JSON.parse(decrypted);
      log.info("Secrets updated in backend memory");
    })
    .catch(log.error);
}

function _getApprovalPreview(toolName, args) {
  const a = args || {};
  if (toolName === 'local_execute') return a.command || '';
  if (toolName === 'session_send') return a.input || '';
  // P2-3: file tools previously previewed as '' — show what/where.
  if (toolName === 'session_attach') return `open ${a.profileId || a.profileName || 'local terminal'}`;
  if (/_write_file$/.test(toolName || '')) return `${a.path || ''} (${(a.content || '').length} chars)`;
  if (/_delete_files$/.test(toolName || '')) return `${a.path || ''} :: ${(a.items || []).map(i => i && i.name).filter(Boolean).join(', ')}`;
  if (/_(copy|move)_files$/.test(toolName || '')) return `${(a.names || []).join(', ')} → ${a.targetPath || ''}`;
  if (/_rename_file$/.test(toolName || '')) return `${a.path || ''}/${a.name || ''} → ${a.newName || ''}`;
  if (/_create_folder$/.test(toolName || '')) return `${a.path || ''}/${a.name || ''}`;
  if (/_download_file$/.test(toolName || '')) return `${a.path || ''} → ${a.localPath || '(inline base64)'}`;
  return '';
}

function reloadProxies() {
  return configService.load(PROXIES_JSON, true)
    .then(r => {
      mainWindow.webContents.send("proxies.loaded", r);
      log.info(PROXIES_JSON + " loaded, event sent");
      return decrypt(r, platform ? platform.keyring : undefined);
    })
    .then(decrypted => {
      allProxies = JSON.parse(decrypted);
      log.info("Proxies updated in backend memory");
    })
    .catch(log.error);
}

function copyExamplePlugins(srcDir, targetDir, logger) {
  fs.mkdirSync(targetDir, { recursive: true });

  const entries = fs.readdirSync(srcDir);
  for (const name of entries) {
    const src = path.join(srcDir, name);
    const dest = path.join(targetDir, name);
    if (fs.statSync(src).isDirectory()) {
      fs.cpSync(src, dest, { recursive: true });
      logger.info(`[first-launch] Installed example plugin: ${name}`);
    }
  }
}
