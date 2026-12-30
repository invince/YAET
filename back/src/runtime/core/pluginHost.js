const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const {execSync} = require('child_process');
const { getAppConfigPath } = require('../services/envConfig');
const { checkChannel } = require('./pluginChannels');
const { manifestHash, manifestHmac } = require('./manifestHash');
const { effectForVerb, ENTRY_VERBS, TOOL_VERBS } = require('../policy/action');
const connectorRegistry = require('../connectors/registry');
const { recordCapabilityDeny } = require('../audit/auditLog');
const {
  registerLazyPrefix,
  unregisterLazyPrefix,
} = require('./pluginRuntime/expressBridge');

// #319: a plugin backend is a whole node process (memory + fds). Five minutes
// is long enough that a user moving between terminals/explorers of the same
// plugin never pays a re-fork, short enough that a plugin touched once stops
// costing anything. 0 or a negative value disables reaping.
const DEFAULT_IDLE_REAP_SECONDS = 300;

/**
 * PluginManager — discovers and loads backend plugins.
 *
 * Scans two directories for plugins:
 *   1. Bundled:  <appRoot>/../plugins/        (shipped with the app)
 *   2. External: <configDir>/plugins/          (user-installed; ~/.yaet in
 *      production, ~/.yaet-debug under NODE_ENV=development — see envConfig.js)
 *
 * External plugins with the same id as a bundled plugin are SKIPPED (security).
 *
 * Usage in electronMain.js:
 *   const pluginManager = new PluginManager(__dirname, log);
 *   pluginManager.discover();
 *   pluginManager.writeMergedManifest();  // before BrowserWindow creation
 *   pluginManager.loadAll(context);       // after core services are ready
 */
class PluginManager {
  /**
   * @param {string} appRoot - Directory whose parent contains plugins/ (e.g. <repo>/back)
   * @param {Object} logger - logger instance (platform logger)
   * @param {Object} [options]
   * @param {Object} [options.ipc] - ipcMain-like object ({handle,on,removeHandler,removeAllListeners}).
   *   Injected by the Electron adapter; src-runtime never requires electron itself.
   */
  constructor(appRoot, logger, options = {}) {
    this.appRoot = appRoot;
    this.logger = logger;
    this.ipc = options.ipc || null;
    // #306: external plugin backends always run out of process. There is no
    // runtime switch - no environment variable, no packaged/dev difference, no
    // "degrade to main" for a plugin that misbehaves. `processRuntime: false` is
    // a constructor option the unit suites use to keep exercising the legacy
    // in-process loading path (which bundled plugins use in production anyway);
    // nothing in the app passes it.
    this.processRuntime = options.processRuntime !== false;
    // One line an operator can grep to know which mode is live.
    this.logger.info(
      `[PluginManager] external plugin runtime: ${this.processRuntime ? 'process' : 'inproc'}`,
    );
    this.utilityProcess = options.utilityProcess || null;
    this.shell = options.shell || null;
    this.getWebContents = options.getWebContents || (() => null);
    this.plugins = new Map(); // id -> { manifest, loaded, module, source }

    // Bundled plugins (shipped with the app)
    this.bundledDir = options.bundledDir || path.join(appRoot, '..', 'plugins');

    // External plugins (user-installed at <configDir>/plugins/). The override
    // exists so a test bootstrap does not scan the developer's real ~/.yaet.
    this.externalDir = options.externalDir || path.join(getAppConfigPath(), 'plugins');

    // User-controlled enabled list for external plugins
    this.enabledListPath = path.join(this.externalDir, 'enabled.json');

    /** Stored from last loadAll() call, reused by reloadExternal() */
    this._lastContext = null;

    // #317: lazy loading. In the process runtime a plugin is only forked when
    // something first needs it; the in-process path (constructor option used by
    // the suites) keeps loading eagerly. `_placeholders` is channel ->
    // { pluginId, kinds } for the forwarding IPC handlers installed up front.
    this._placeholders = new Map();

    // #320: express prefixes this manager registered with the lazy middleware.
    this._lazyPrefixes = new Set();

    // Load the enabled list
    this._enabledList = this._loadEnabledList();
  }

  /**
   * Load the user-controlled enabled plugins list from disk.
   * Format: { "plugin-id": true | { enabled: true, hash: "..." }, ... }
   */
  _loadEnabledList() {
    try {
      if (fs.existsSync(this.enabledListPath)) {
        const raw = fs.readFileSync(this.enabledListPath, 'utf-8');
        const parsed = JSON.parse(raw);
        if (typeof parsed === 'object' && parsed !== null) {
          // Normalize: convert `true` to `{ enabled: true }` for consistency
          const normalized = {};
          for (const [key, val] of Object.entries(parsed)) {
            if (val === true) {
              normalized[key] = {enabled: true};
            } else if (typeof val === 'object' && val !== null) {
              normalized[key] = val;
            }
          }
          return normalized;
        }
      }
    } catch {}
    return {};
  }

  /**
   * Save the enabled list to disk.
   */
  _saveEnabledList() {
    try {
      const dir = path.dirname(this.enabledListPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, {recursive: true});
      }
      fs.writeFileSync(this.enabledListPath, JSON.stringify(this._enabledList, null, 2), 'utf-8');
    } catch (err) {
      this.logger.warn(`[PluginManager] Could not save enabled list: ${err.message}`);
    }
  }

  /**
   * Enable an external plugin. Adds it to the user-controlled enabled list
   * and stores the manifest hash for integrity verification.
   * @param {string} id - Plugin ID
   * @param {Object} [manifest] - Plugin manifest to hash (optional, for hash storage)
   */
  enablePlugin(id, manifest) {
    // Keep whatever the entry already carried (e.g. the pinned frontend code
    // hash) — re-enabling must not silently drop the pin.
    const entry = {...(this._enabledList[id] || {}), enabled: true};
    if (manifest) {
      entry.hash = this._computeManifestHash(manifest);
    }
    this._enabledList[id] = entry;
    this._saveEnabledList();
  }

  /**
   * Disable an external plugin. Removes it from the user-controlled enabled list.
   */
  disablePlugin(id) {
    delete this._enabledList[id];
    this._saveEnabledList();
  }

  // ── Manifest integrity verification (P0-S4 Phase 2) ────────────────────

  /**
   * Compute SHA-256 hash of a manifest object.
   * Excludes _hash and _hmac fields to avoid circular dependency.
   */
  /** SHA-256 of plugin frontend code (pinned at enable, verified at load). */
  static hashCode(text) {
    return crypto.createHash('sha256').update(String(text), 'utf-8').digest('hex');
  }

  /**
   * Pin the frontend code hash for a plugin. Called when the user enables the
   * plugin — that is the moment trust is granted, so it is also the moment the
   * code being trusted is recorded.
   */
  setCodeHash(id, hash) {
    const entry = this._enabledList[id] || {enabled: true};
    entry.codeHash = String(hash);
    this._enabledList[id] = entry;
    this._saveEnabledList();
  }

  getCodeHash(id) {
    const entry = this._enabledList[id];
    return (entry && typeof entry.codeHash === 'string') ? entry.codeHash : null;
  }

  /**
   * Check plugin frontend code against the pinned hash.
   *
   * Why this exists: plugin code is injected into the app document and therefore
   * runs with the app's whole IPC bridge (see the sandbox issue). Until that is
   * fixed, the least we can do is guarantee the code we execute is the code the
   * user enabled — a file dropped into ~/.yaet/plugins/<id>/frontend/index.js
   * afterwards must not run.
   *
   * @returns {{ok: true}|{ok: false, reason: 'mismatch'|'no-pin', expected?: string, actual?: string}}
   */
  verifyFrontendCode(id, code) {
    const pinned = this.getCodeHash(id);
    const actual = PluginManager.hashCode(code);
    if (!pinned) return {ok: false, reason: 'no-pin', actual};
    if (pinned !== actual) return {ok: false, reason: 'mismatch', expected: pinned, actual};
    return {ok: true};
  }

  _computeManifestHash(manifest) {
    return manifestHash(manifest);
  }

  /**
   * Compute HMAC-SHA256 of a manifest using a key.
   */
  _computeManifestHmac(manifest, key) {
    return manifestHmac(manifest, key);
  }

  /**
   * Verify manifest integrity against stored hash.
   * Returns { valid: boolean, reason?: string }
   */
  _verifyManifestIntegrity(id, manifest, source) {
    // Compute current hash
    const currentHash = this._computeManifestHash(manifest);

    if (source === 'bundled') {
      // Bundled plugins: verify against pre-computed hashes file
      const hashesPath = path.join(this.bundledDir, 'manifest-hashes.json');
      try {
        if (fs.existsSync(hashesPath)) {
          const hashes = JSON.parse(fs.readFileSync(hashesPath, 'utf-8'));
          if (hashes[id] && hashes[id] !== currentHash) {
            return {valid: false, reason: `Bundled plugin "${id}" manifest hash mismatch — possible tampering`};
          }
        }
      } catch {}
    } else if (source === 'external') {
      // External plugins: verify against hash stored when enabled
      const enabledEntry = this._enabledList[id];
      if (enabledEntry && typeof enabledEntry === 'object' && enabledEntry.hash) {
        if (enabledEntry.hash !== currentHash) {
          return {valid: false, reason: `External plugin "${id}" manifest hash mismatch — possible tampering after enable`};
        }
      }
    }

    return {valid: true, hash: currentHash};
  }

  /**
   * Verify optional HMAC signature on a manifest.
   * Requires user-provided signing key in <configDir>/signing.key
   * Returns { valid: boolean, reason?: string }
   */
  _verifyManifestHmac(manifest, pluginDir) {
    if (!manifest._hmac) return {valid: true}; // No HMAC = skip verification

    const signingKeyPath = path.join(getAppConfigPath(), 'signing.key');
    try {
      if (!fs.existsSync(signingKeyPath)) {
        return {valid: false, reason: `Plugin declares HMAC signature but no signing key found at ${signingKeyPath}`};
      }
      const key = fs.readFileSync(signingKeyPath, 'utf-8').trim();
      const expected = this._computeManifestHmac(manifest, key);
      if (expected !== manifest._hmac) {
        return {valid: false, reason: `Plugin HMAC signature verification failed`};
      }
      return {valid: true};
    } catch (err) {
      return {valid: false, reason: `HMAC verification error: ${err.message}`};
    }
  }

  /**
   * Scan both bundled and external plugin directories.
   * External plugins override bundled ones with the same id.
   */
  discover() {
    // 1. Discover bundled plugins first
    this._scanDirectory(this.bundledDir, 'bundled');

    // 2. Discover external plugins (overrides bundled)
    this._scanDirectory(this.externalDir, 'external');
  }

  /**
   * Validate the optional `expressPrefix` manifest field (#320). It names the
   * `/api/...` subtree whose first request starts the plugin; params and
   * wildcards would make "which plugin owns this path" ambiguous.
   */
  _validateExpressPrefix(prefix) {
    if (typeof prefix !== 'string' || !prefix.startsWith('/api/')) {
      return 'must be a string starting with /api/';
    }
    if (prefix.endsWith('/')) return 'must not end with a slash';
    if (prefix.includes(':')) return 'must not contain : params';
    if (prefix.includes('*')) return 'must not contain * wildcards';
    return null;
  }

  /** The id of a different plugin that already declared this prefix, if any. */
  _expressPrefixOwner(prefix, id) {
    for (const [otherId, plugin] of this.plugins) {
      if (otherId === id) continue;
      if (plugin && plugin.manifest && plugin.manifest.expressPrefix === prefix) return otherId;
    }
    return null;
  }

  /**
   * Scan a single directory for plugins.
   * @param {string} dir - Directory to scan
   * @param {string} source - 'bundled' or 'external'
   */
  _scanDirectory(dir, source) {
    if (!fs.existsSync(dir)) {
      if (source === 'bundled') {
        this.logger.warn(`[PluginManager] Bundled plugins directory not found: ${dir}`);
      }
      return;
    }

    const entries = fs.readdirSync(dir, {withFileTypes: true});
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.')) continue; // skip hidden dirs

      const manifestPath = path.join(dir, entry.name, 'manifest.json');
      if (!fs.existsSync(manifestPath)) continue;

      try {
        const raw = fs.readFileSync(manifestPath, 'utf-8');
        const manifest = JSON.parse(raw);

        if (!manifest.id || !manifest.category || !manifest.profileType) {
          this.logger.warn(`[PluginManager] Invalid manifest in ${entry.name}, skipping`);
          continue;
        }

        const existing = this.plugins.get(manifest.id);
        if (existing) {
          if (source === 'external') {
            this.logger.warn(`[PluginManager] External plugin "${manifest.id}" blocked — id conflicts with bundled plugin`);
            continue;
          }
          this.logger.info(`[PluginManager] Bundled plugin overrides previous: ${manifest.id}`);
        }

        // #320: an express prefix is how a lazy plugin's HTTP routes are woken.
        // Validate the shape and refuse a prefix another plugin already owns —
        // last-one-win would make one explorer's routes unreachable.
        if (manifest.expressPrefix !== undefined) {
          const invalid = this._validateExpressPrefix(manifest.expressPrefix);
          if (invalid) {
            this.logger.warn(`[PluginManager] ${manifest.id} refused expressPrefix '${String(manifest.expressPrefix)}': ${invalid}`);
            continue;
          }
          const owner = this._expressPrefixOwner(manifest.expressPrefix, manifest.id);
          if (owner) {
            this.logger.warn(`[PluginManager] ${manifest.id} refused expressPrefix '${manifest.expressPrefix}': already claimed by ${owner}`);
            continue;
          }
        }

        // P0-S4: External plugins default to disabled unless explicitly enabled
        // by the user in ~/.yaet/plugins/enabled.json
        if (source === 'external') {
          const enabledEntry = this._enabledList[manifest.id];
          manifest.enabled = !!(enabledEntry && (enabledEntry.enabled !== false));
          if (!manifest.enabled) {
            this.logger.info(`[PluginManager] External plugin "${manifest.id}" is not enabled — skipping (use enablePlugin() to enable)`);
          }
        }

        // P0-S4 Phase 2: Verify manifest integrity
        const integrity = this._verifyManifestIntegrity(manifest.id, manifest, source);
        if (!integrity.valid) {
          this.logger.error(`[PluginManager] ${integrity.reason}`);
          if (source === 'external') {
            continue; // Skip tampered external plugins
          }
          // For bundled plugins, warn but continue (may be dev mode)
          this.logger.warn(`[PluginManager] Continuing despite hash mismatch (bundled plugin)`);
        }

        // P0-S4 Phase 2: Verify optional HMAC signature
        const hmacResult = this._verifyManifestHmac(manifest, path.join(dir, entry.name));
        if (!hmacResult.valid) {
          this.logger.error(`[PluginManager] ${hmacResult.reason}`);
          if (source === 'external') {
            continue; // Skip plugins with invalid HMAC
          }
        }

        this.plugins.set(manifest.id, {
          manifest,
          loaded: false,
          module: null,
          source,
          baseDir: dir,
        });

        this.logger.info(`[PluginManager] Discovered ${source} plugin: ${manifest.id} v${manifest.version} (enabled: ${manifest.enabled})`);

        // Auto-install plugin dependencies if package.json exists
        // (with --ignore-scripts for security)
        this._installPluginDeps(path.join(dir, entry.name));
      } catch (err) {
        this.logger.error(`[PluginManager] Failed to parse manifest in ${entry.name}:`, err.message);
      }
    }
  }

  /**
   * Load all enabled plugins.
   * @param {Object} context - Shared context passed to all plugins
   */
  loadAll(context) {
    this._lastContext = context;
    const pending = [];
    for (const [id, plugin] of this.plugins) {
      if (!plugin.manifest.enabled) {
        this.logger.info(`[PluginManager] Plugin ${id} is disabled, skipping`);
        continue;
      }
      // #317: in the process runtime, loading means preparing - manifest
      // discovery already happened, connectors get a lazy proxy, IPC channels
      // get a forwarding placeholder. No child is forked here.
      if (this.processRuntime) {
        this._prepareLazyPlugin(id, plugin);
        continue;
      }
      const result = this._loadPlugin(id, plugin, context);
      if (result && typeof result.then === 'function') pending.push(result);
    }
    // Bundled plugins are already loaded synchronously above; only external
    // plugins in the process runtime are async. With the flag off this resolves
    // immediately, so existing callers are unaffected.
    // allSettled: one plugin failing to start must not reject the whole load.
    if (pending.length === 0) return Promise.resolve();
    return Promise.allSettled(pending).then((results) => {
      for (const result of results) {
        if (result.status === 'rejected') {
          this.logger.error(`[PluginManager] Plugin failed to start: ${result.reason && result.reason.message}`);
        }
      }
    });
  }

  /**
   * Register the lazy surface for one plugin without forking it (#317):
   * a connector proxy for its profile type and a forwarding IPC placeholder
   * for every channel it declares.
   */
  _prepareLazyPlugin(id, plugin) {
    if (plugin.prepared) return;
    plugin.prepared = true;

    const type = plugin.manifest.profileType;
    if (type && !connectorRegistry.hasConnector(type) && !connectorRegistry.hasDesktop(type)) {
      connectorRegistry.registerLazyConnector(type, () => this._ensureStarted(id));
    }

    this._installPlaceholders(id, plugin);

    // #320: the first HTTP request under this prefix starts the backend. The
    // manager owns the single-flight; the middleware only waits on it.
    const prefix = plugin.manifest.expressPrefix;
    if (prefix) {
      registerLazyPrefix(prefix, {
        pluginId: id,
        start: () => this._ensureStarted(id),
        isStarted: () => !!(plugin.runtime && plugin.loaded),
      });
      this._lazyPrefixes.add(prefix);
    }
  }

  /**
   * Start a plugin's backend on first need. Single-flight (#317): concurrent
   * callers share one start promise, so the child is forked exactly once.
   */
  _ensureStarted(id) {
    const plugin = this.plugins.get(id);
    if (!plugin) {
      return Promise.reject(Object.assign(
        new Error(`Unknown plugin '${id}'`),
        { code: 'PLUGIN_RUNTIME_START_FAILED' },
      ));
    }
    if (plugin.runtime && plugin.loaded) return Promise.resolve(plugin.runtime);
    // #319: a reap is in progress. Wait for it instead of racing it - the call
    // then starts a fresh child (or fails clearly), never hangs on a dying one.
    if (plugin.reapPromise) {
      return plugin.reapPromise.then(() => this._ensureStarted(id));
    }
    if (plugin.startPromise) return plugin.startPromise;

    plugin.startPromise = Promise.resolve(this._loadPlugin(id, plugin, this._lastContext))
      .then((runtime) => {
        if (!runtime) {
          throw Object.assign(
            new Error(`Plugin '${id}' did not start`),
            { code: 'PLUGIN_RUNTIME_START_FAILED' },
          );
        }
        this._scheduleReap(id);
        return runtime;
      })
      .finally(() => {
        plugin.startPromise = null;
      });
    return plugin.startPromise;
  }

  // ── #319: idle reap ───────────────────────────────────────────────────

  /**
   * The configured idle threshold in milliseconds, 0 when reaping is off.
   * Settings arrive as a plain object from the renderer (or a getter in the
   * headless host); an absent field means the default, an explicit 0 disables.
   */
  _reapThresholdMs() {
    const context = this._lastContext;
    if (!context) return 0;
    let settings = context.settings;
    if (typeof settings === 'function') {
      try { settings = settings(); } catch { settings = null; }
    }
    const general = settings && settings.general;
    const raw = general && general.pluginIdleReapSeconds !== undefined
      ? general.pluginIdleReapSeconds
      : DEFAULT_IDLE_REAP_SECONDS;
    const seconds = Number(raw);
    if (!Number.isFinite(seconds) || seconds <= 0) return 0;
    return seconds * 1000;
  }

  /** Restart the idle clock for a plugin after any activity. */
  _touchPlugin(id) {
    const plugin = this.plugins.get(id);
    if (!plugin || plugin.reaping) return;
    this._scheduleReap(id);
  }

  _clearReapTimer(plugin) {
    if (plugin && plugin.reapTimer) {
      clearTimeout(plugin.reapTimer);
      plugin.reapTimer = null;
    }
  }

  _scheduleReap(id) {
    const plugin = this.plugins.get(id);
    if (!plugin) return;
    this._clearReapTimer(plugin);
    if (plugin.reaping || !plugin.runtime || !plugin.loaded) return;
    if (plugin.runtime.exited) return;
    const threshold = this._reapThresholdMs();
    if (!threshold) return;
    plugin.reapTimer = setTimeout(() => {
      plugin.reapTimer = null;
      this._maybeReap(id);
    }, threshold);
    // Never keep the process (or a test runner) alive just for a reap.
    if (typeof plugin.reapTimer.unref === 'function') plugin.reapTimer.unref();
  }

  /**
   * Stop the child if - and only if - it is still completely idle at the
   * moment the timer fires. The check and the stop decision happen in one
   * synchronous block, so a request that arrives first is seen by isIdle();
   * one that arrives during the stop waits on reapPromise and forks again.
   */
  _maybeReap(id) {
    const plugin = this.plugins.get(id);
    if (!plugin || plugin.reaping || plugin.startPromise) {
      this._scheduleReap(id);
      return;
    }
    const runtime = plugin.runtime;
    if (!runtime || !plugin.loaded || typeof runtime.isIdle !== 'function' || !runtime.isIdle()) {
      this._scheduleReap(id);
      return;
    }

    plugin.reaping = true;
    plugin.loaded = false;
    const done = runtime.stop({ keepPlaceholders: true })
      .catch((err) => {
        this.logger.warn(`[PluginManager] Idle reap of ${id} failed: ${err.message}`);
      })
      .then(() => {
        if (plugin.runtime === runtime) plugin.runtime = null;
        this._rearmConnector(plugin);
        plugin.reaping = false;
        plugin.reapPromise = null;
        this.logger.info(`[PluginManager] Reaped idle plugin ${id}`);
      });
    plugin.reapPromise = done;
  }

  /**
   * Put the connector type back behind a lazy proxy: the child that owned the
   * real factory is gone, so the next method call must fork it again instead
   * of talking to a dead remote connector.
   */
  _rearmConnector(plugin) {
    const type = plugin.manifest && plugin.manifest.profileType;
    if (!type) return;
    if (!connectorRegistry.hasConnector(type) && !connectorRegistry.hasDesktop(type)) return;
    if (typeof connectorRegistry.rearmLazyConnector !== 'function') return;
    connectorRegistry.rearmLazyConnector(type, () => this._ensureStarted(plugin.manifest.id));
  }

  /**
   * Install forwarding handlers for a plugin's declared channels before its
   * child exists. The first message starts the child, then goes through the
   * normal host gate to the handler the child registers.
   */
  _installPlaceholders(id, plugin) {
    if (!this.ipc) return;
    const ipc = plugin.manifest.ipc || {};
    const wanted = new Map(); // channel -> Set<'invoke' | 'on'>
    const add = (channel, kind) => {
      if (!channel) return;
      if (!wanted.has(channel)) wanted.set(channel, new Set());
      wanted.get(channel).add(kind);
    };
    for (const channel of ipc.invoke || []) add(channel, 'invoke');
    for (const channel of ipc.on || []) add(channel, 'on');
    // `ipc.send` is renderer -> plugin: the plugin answers with ipcMain.on.
    for (const channel of ipc.send || []) add(channel, 'on');

    for (const [channel, kinds] of wanted) {
      if (this._placeholders.has(channel)) {
        this.logger.warn(`[PluginManager] ${id} cannot claim '${channel}': already has a placeholder (PLUGIN_CHANNEL_TAKEN)`);
        continue;
      }
      const verdict = this._placeholderGate(id, plugin.manifest, channel, kinds);
      if (!verdict.ok) {
        recordCapabilityDeny({ pluginId: id, surface: 'channel', name: channel, code: verdict.code, message: verdict.message });
        this.logger.warn(`[PluginManager] ${id} refused placeholder ${channel} (${verdict.code})`);
        continue;
      }
      if (kinds.has('on') && typeof this.ipc.listenerCount === 'function'
          && this.ipc.listenerCount(channel) > 0) {
        this.logger.warn(`[PluginManager] ${id} refused on:${channel}: channel already has listeners (PLUGIN_CHANNEL_TAKEN)`);
        continue;
      }

      const record = { pluginId: id, kinds: new Set() };
      try {
        if (kinds.has('invoke')) {
          this.ipc.handle(channel, (event, data) => this._forwardPlaceholder(id, 'invoke', channel, data, event));
          record.kinds.add('handle');
        }
        if (kinds.has('on')) {
          this.ipc.on(channel, (event, data) => {
            this._forwardPlaceholder(id, 'on', channel, data, event).catch((err) => {
              this.logger.warn(`[PluginManager] ${id} on(${channel}) failed: ${err.message}`);
            });
          });
          record.kinds.add('on');
        }
      } catch (err) {
        this.logger.warn(`[PluginManager] ${id} could not install placeholder ${channel}: ${err.message}`);
        continue;
      }
      this._placeholders.set(channel, record);
    }
  }

  _placeholderGate(id, manifest, channel, kinds) {
    for (const kind of kinds) {
      const gateKind = kind === 'invoke' ? 'invoke' : 'on';
      let verdict = checkChannel({ pluginId: id, manifest, kind: gateKind, channel });
      if (!verdict.ok && kind === 'on') {
        verdict = checkChannel({ pluginId: id, manifest, kind: 'send', channel });
      }
      if (!verdict.ok) return verdict;
    }
    const verb = ENTRY_VERBS[channel] || TOOL_VERBS[channel];
    if (effectForVerb(verb) === 'privilege') {
      return {
        ok: false,
        code: 'PLUGIN_CHANNEL_FORBIDDEN',
        message: `Channel '${channel}' is a privilege action`,
      };
    }
    return { ok: true };
  }

  _forwardPlaceholder(id, kind, channel, data, event) {
    return this._ensureStarted(id).then((runtime) => runtime.callIn(
      kind,
      channel,
      data,
      { webContentsId: event && event.sender ? event.sender.id : undefined },
    ));
  }

  /**
   * Stop every plugin backend that runs out of process (#310).
   *
   * Without this, a host that loads plugins and then exits leaves forked
   * children behind - in tests that means the runner never drains, in the app it
   * means orphaned node processes after quit.
   */
  async stopAll() {
    // #319: cancel idle timers and let an in-progress reap finish before
    // stopping, so two stop() calls never run on the same child.
    for (const plugin of this.plugins.values()) this._clearReapTimer(plugin);
    await Promise.allSettled(
      [...this.plugins.values()].map((plugin) => plugin.reapPromise).filter(Boolean),
    );

    const running = [...this.plugins.values()]
      .map((plugin) => plugin.runtime)
      .filter((runtime) => runtime && typeof runtime.stop === 'function');
    await Promise.allSettled(running.map((runtime) => runtime.stop()));

    // #320: a stopped manager must not leave prefixes pointing at a dead
    // single-flight; tests create many managers in one process.
    for (const prefix of this._lazyPrefixes) unregisterLazyPrefix(prefix);
    this._lazyPrefixes.clear();
  }

  /**
   * Rescan the external plugin directory and load any newly discovered plugins.
   * Already-loaded plugins are kept (Node.js module cache prevents true unload).
   */
  reloadExternal() {
    const context = this._lastContext;
    if (!context) {
      this.logger.warn('[PluginManager] No context available for reload');
      return;
    }

    if (this.processRuntime) {
      return this._reloadExternalProcess(context);
    }

    // Remove IPC handlers for previously loaded external plugins before re-registering
    for (const [, plugin] of this.plugins) {
      if (plugin.source === 'external' && plugin.loaded) {
        this._removePluginHandlers(plugin);
      }
    }

    // Forget previously discovered external plugins so _scanDirectory re-adds them
    for (const [id, plugin] of this.plugins) {
      if (plugin.source === 'external') {
        this.plugins.delete(id);
      }
    }

    this._scanDirectory(this.externalDir, 'external');

    for (const [id, plugin] of this.plugins) {
      if (plugin.source === 'external' && !plugin.loaded) {
        this._loadPlugin(id, plugin, context);
      }
    }

    this.writeMergedManifest();
    this.logger.info('[PluginManager] External plugins reloaded');
  }

  /**
   * Process-runtime reload: stop every child first (their channels die with
   * them), then rediscover and start fresh processes. Errors are logged, not
   * thrown, because the IPC caller may not await this.
   */
  async _reloadExternalProcess(context) {
    // #317: remember which external plugins were actually running, so a reload
    // restarts those and leaves every idle one alone.
    const wasRunning = new Set();
    for (const [id, plugin] of this.plugins) {
      if (plugin.source === 'external' && plugin.loaded) wasRunning.add(id);
    }

    for (const [, plugin] of this.plugins) {
      if (plugin.source === 'external' && plugin.runtime) {
        try {
          await plugin.runtime.stop();
        } catch (err) {
          this.logger.warn(`[PluginManager] Failed to stop plugin runtime: ${err.message}`);
        }
      }
    }

    for (const [, plugin] of this.plugins) {
      if (plugin.source === 'external' && plugin.loaded) {
        this._removePluginHandlers(plugin);
      }
    }

    for (const [id, plugin] of this.plugins) {
      if (plugin.source === 'external') {
        const prefix = plugin.manifest && plugin.manifest.expressPrefix;
        if (prefix) {
          unregisterLazyPrefix(prefix);
          this._lazyPrefixes.delete(prefix);
        }
        this.plugins.delete(id);
      }
    }

    this._scanDirectory(this.externalDir, 'external');

    const pending = [];
    for (const [id, plugin] of this.plugins) {
      if (plugin.source === 'external' && !plugin.loaded) {
        // #317: a reload must not fork a plugin nobody is using. Only the ones
        // that were running before the reload are started again; the rest get
        // their lazy surface back and stay cold (this is what made opening the
        // plugin manager turn every external plugin green).
        if (!wasRunning.has(id)) {
          this._prepareLazyPlugin(id, plugin);
          continue;
        }
        const result = this._loadPlugin(id, plugin, context);
        if (result && typeof result.then === 'function') pending.push(result);
      }
    }

    const results = await Promise.allSettled(pending);
    for (const result of results) {
      if (result.status === 'rejected') {
        this.logger.error(`[PluginManager] Plugin runtime reload failed: ${result.reason && result.reason.message}`);
      }
    }

    this.writeMergedManifest();
    this.logger.info('[PluginManager] External plugins reloaded');
  }

  /**
   * Remove previously registered IPC handlers for a plugin (so re-registration works on reload).
   */
  _removePluginHandlers(plugin) {
    const ipc = plugin.manifest.ipc || {};
    if (!this.ipc) return;
    const invokeChannels = ipc.invoke || [];
    for (const ch of invokeChannels) {
      try { this.ipc.removeHandler(ch); } catch {}
    }
  }

  /**
   * Run npm install in the plugin directory if package.json exists
   * and node_modules is missing (or package.json is newer).
   * Uses --ignore-scripts to prevent postinstall hook execution (P0-S4).
   */
  _installPluginDeps(pluginDir) {
    const pkgPath = path.join(pluginDir, 'package.json');
    if (!fs.existsSync(pkgPath)) return;

    const nmPath = path.join(pluginDir, 'node_modules');
    if (fs.existsSync(nmPath)) {
      // Skip if node_modules already exists and is newer than package.json
      try {
        const pkgMtime = fs.statSync(pkgPath).mtimeMs;
        const nmMtime = fs.statSync(nmPath).mtimeMs;
        if (nmMtime >= pkgMtime) return;
      } catch {}
    }

    this.logger.info(`[PluginManager] Installing deps for plugin: ${path.basename(pluginDir)}`);
    try {
      execSync('npm install --ignore-scripts', {
        cwd: pluginDir,
        stdio: 'pipe',
        timeout: 60000,
      });
      this.logger.info(`[PluginManager] Deps installed for: ${path.basename(pluginDir)}`);
    } catch (err) {
      this.logger.warn(`[PluginManager] npm install failed for ${path.basename(pluginDir)}: ${err.message}`);
    }
  }

  /**
   * Load a single plugin's backend module.
   */
  _loadPlugin(id, plugin, context) {
    const backendRelative = plugin.manifest.backend || './backend/index.js';
    const backendPath = path.join(plugin.baseDir, id, backendRelative);

    if (!fs.existsSync(backendPath)) {
      this.logger.warn(`[PluginManager] Backend entry not found for ${id}: ${backendPath}`);
      return;
    }

    // #306/#310: every backend runs out of process - bundled included. The
    // in-process loader below remains reachable only through the constructor
    // option the suites use (`processRuntime: false`); nothing in the app passes
    // it, and there is no environment switch.
    if (this.processRuntime) {
      return this._loadOutOfProcess(id, plugin, context);
    }

    // Provide a require function rooted at the project root so external plugins
    // can resolve npm deps (like ssh2) from the project's node_modules
    const appRoot = path.join(this.appRoot, '..');
    const {createRequire} = require('module');
    const projectRequire = createRequire(path.join(appRoot, 'noop.js'));

    // Build restricted context — capability-based security (P0-S4)
    const allowedChannels = this._getAllowedChannels(plugin);
    const restrictedIpc = this._createRestrictedIpc(allowedChannels);
    const restrictedSecrets = this._createRestrictedSecrets(context.secretService, plugin.manifest);
    const restrictedRequire = this._createRestrictedRequire(projectRequire, plugin.manifest, plugin.source);
    const restrictedRuntime = this._createRestrictedRuntime(context.runtimeAPI, plugin.manifest);

    const restricted = {
      ipcMain: restrictedIpc,
      secretService: restrictedSecrets,
      runtimeAPI: restrictedRuntime,
      projectRequire: restrictedRequire,
    };
    const pluginContext = plugin.source === 'external'
      ? this._externalPluginContext(context, restricted)
      : { ...context, ...restricted, appRoot };

    try {
      const backendModule = require(backendPath);

      // Final contract is createRoutes(ctx); `register(ctx)` is the legacy alias
      // (dropped from every shipped plugin in Phase 2). Checking only `register`
      // here made all 10 built-in plugins bail out silently: every terminal tab
      // opened with no IPC routes registered and no output at all.
      const routes = typeof backendModule.createRoutes === 'function'
        ? backendModule.createRoutes
        : backendModule.register;
      if (typeof routes !== 'function') {
        this.logger.warn(`[PluginManager] Plugin ${id} exports neither createRoutes() nor register()`);
        return;
      }
      routes.call(backendModule, pluginContext);
      plugin.loaded = true;
      plugin.module = backendModule;

      this.logger.info(`[PluginManager] Loaded plugin: ${id} (${plugin.source})`);
    } catch (err) {
      this.logger.error(`[PluginManager] Failed to load plugin ${id}:`, err.message);
    }
  }

  /**
   * Start a plugin backend in its own process (#306 D1-a, bundled since #310).
   * Returns a Promise so loadAll() can await it without blocking the others.
   */
  _loadOutOfProcess(id, plugin, context) {
    const { PluginRuntimeHost } = require('./pluginRuntime/host');
    const { createForkTransport } = require('./pluginRuntime/transport');

    const pluginDir = path.join(plugin.baseDir, id);
    const projectRoot = path.join(this.appRoot, '..');
    // Always `child_process.fork`. Electron's `utilityProcess.fork` accepts
    // `execArgv` in its typings but does not hand them to the child, so the
    // permission model silently stayed off there (the child reports
    // sandboxed:false and main logs it). A forked child under Electron runs as
    // Node (`ELECTRON_RUN_AS_NODE`), where `--permission` really applies.
    const transportFactory = (opts) => createForkTransport({
      ...opts,
      env: { ...(opts.env || {}), ELECTRON_RUN_AS_NODE: '1' },
    });

    const settingsGetter = typeof context.settings === 'function'
      ? context.settings
      : () => context.settings;
    const secretsGetter = typeof context.secretService === 'function'
      ? context.secretService
      : () => context.secretService;
    const expressAppGetter = typeof context.expressApp === 'function'
      ? context.expressApp
      : () => context.expressApp;
    const terminalMapGetter = typeof context.terminalMap === 'function'
      ? context.terminalMap
      : () => context.terminalMap;
    const sessionRegistryGetter = typeof context.sessionRegistry === 'function'
      ? context.sessionRegistry
      : () => context.sessionRegistry;

    const runtime = new PluginRuntimeHost({
      log: this.logger,
      transportFactory,
      ipcMain: this.ipc,
      shell: this.shell,
      getSettings: settingsGetter,
      getSecrets: secretsGetter,
      getWebContents: this.getWebContents,
      expressApp: expressAppGetter,
      connectorRegistry: require('../../runtime/connectors/registry'),
      terminalMap: terminalMapGetter,
      sessionRegistry: sessionRegistryGetter,
      // #311: ssh verifies host keys against the store main owns; the child only
      // gets a capability proxy, never the file.
      knownHosts: () => context.knownHostsService,
      // RDP certificate pins: main owns rdp_known_hosts.json, the child only
      // gets a capability proxy (same pattern as SSH known_hosts).
      rdpKnownHosts: () => context.rdpKnownHostsService,
      // #339-B: proxied connections are opened by main's ProxyService; the
      // child only ever receives a local forwarding endpoint to dial.
      proxyTunnel: () => context.proxyTunnel,
      proxyService: () => context.proxyService,
      // C1: terminal recording registry, injected like the other capabilities.
      sessionRecorder: typeof context.sessionRecorder === 'function'
        ? context.sessionRecorder
        : () => context.sessionRecorder,
      // #317: the host must know which channels this plugin already owns via
      // the lazy placeholders, so the child's own registration is absorbed
      // rather than double-registered or refused as taken.
      ownsPlaceholder: (channel) => {
        const record = this._placeholders.get(channel);
        return record && record.pluginId === id ? record : null;
      },
      onChannelReleased: (channel) => {
        const record = this._placeholders.get(channel);
        if (record && record.pluginId === id) this._placeholders.delete(channel);
      },
      // #319: any traffic in either direction restarts this plugin's idle clock.
      onActivity: () => this._touchPlugin(id),
    });
    plugin.runtime = runtime;

    return runtime.start(plugin, {
      allowedModules: plugin.manifest.dependencies || [],
      projectRoot,
      // Bundled plugins import the app's own modules (`back/src/...`); their
      // plugin directory alone would deny those reads. External plugins get
      // nothing extra - their code must be self-contained.
      readPaths: plugin.source === 'bundled' ? [this.appRoot] : [],
      // Declared, per-plugin: a backend that ships a native addon needs
      // `--allow-addons`, which the permission model otherwise refuses.
      allowAddons: Array.isArray(plugin.manifest.nativeDependencies)
        && plugin.manifest.nativeDependencies.length > 0,
      // Bundled plugins that declare `child_process` in their manifest
      // dependencies may spawn (RDP launches mstsc on Windows, WinRM needs
      // exec). Under --permission that is denied unless we opt in; external
      // plugins never get this.
      allowChildProcess: plugin.source === 'bundled'
        && Array.isArray(plugin.manifest.dependencies)
        && plugin.manifest.dependencies.includes('child_process'),
    }).catch((err) => {
      this.logger.error(`[PluginManager] Failed to start plugin ${id} in process runtime: ${err.message}`);
      throw err;
    });
  }

  /**
   * The whole surface an external plugin backend can see. Deliberately a literal:
   * a key added to the host context must not reach third-party code by default.
   * `appRoot` is withheld — no plugin uses it, and it discloses the install path.
   */
  _externalPluginContext(context, restricted) {
    return {
      logger: context.logger,
      platform: context.platform,
      terminalMap: context.terminalMap,
      sessionRegistry: context.sessionRegistry,
      proxyService: context.proxyService,
      proxyTunnel: context.proxyTunnel,
      knownHostsService: context.knownHostsService,
      expressApp: context.expressApp,
      settings: context.settings,
      ...restricted,
    };
  }

  /**
   * Get the set of IPC channels a plugin is allowed to register handlers for.
   * Only channels declared in the plugin's manifest are allowed.
   */
  _getAllowedChannels(plugin) {
    const ipc = plugin.manifest.ipc || {};
    return new Set([
      ...(ipc.send || []),
      ...(ipc.invoke || []),
      ...(ipc.on || []),
    ]);
  }

  /**
   * Create a restricted ipcMain-like object that only allows registering
   * handlers for channels declared in the plugin's manifest.
   */
  _createRestrictedIpc(allowedChannels) {
    const ipcMain = this.ipc;
    const self = this;

    if (!ipcMain) {
      // Headless/test host with no IPC: plugins still load, but channel
      // registration is a no-op (the adapter that owns IPC injects this).
      return {
        handle() {}, on() {}, removeHandler() {}, removeAllListeners() {},
      };
    }

    return {
      handle(channel, handler) {
        if (!allowedChannels.has(channel)) {
          self.logger.warn(`[PluginManager] Plugin blocked from registering undeclared channel: ${channel}`);
          return;
        }
        return ipcMain.handle(channel, handler);
      },
      on(channel, handler) {
        if (!allowedChannels.has(channel)) {
          self.logger.warn(`[PluginManager] Plugin blocked from listening on undeclared channel: ${channel}`);
          return;
        }
        return ipcMain.on(channel, handler);
      },
      removeHandler(channel) {
        return ipcMain.removeHandler(channel);
      },
      removeAllListeners(channel) {
        return ipcMain.removeAllListeners(channel);
      },
    };
  }

  /**
   * Create a restricted secretService that only returns secrets matching
   * the types declared in the plugin's manifest (secretTypes field).
   * Plugins cannot access secrets of undeclared types.
   */
  _createRestrictedSecrets(secretServiceGetter, manifest) {
    const allowedTypes = new Set(manifest.secretTypes || []);
    const self = this;

    function restrictedSecretService() {
      const allSecrets = secretServiceGetter();
      const allArray = allSecrets?.secrets || (Array.isArray(allSecrets) ? allSecrets : []);

      // Filter secrets by declared types only
      const filtered = allowedTypes.size > 0
        ? allArray.filter(s => allowedTypes.has(s.type))
        : [];

      return {
        secrets: filtered,
        findSecretById(id) {
          const found = allArray.find(s => s.id === id);
          if (found && !allowedTypes.has(found.type)) {
            self.logger.warn(`[PluginManager] Plugin denied access to secret "${found.name}" (type: ${found.type} not declared)`);
            return null;
          }
          return found || null;
        },
        findSecretByName(name) {
          const found = allArray.find(s => s.name === name);
          if (found && !allowedTypes.has(found.type)) {
            self.logger.warn(`[PluginManager] Plugin denied access to secret "${found.name}" (type: ${found.type} not declared)`);
            return null;
          }
          return found || null;
        },
      };
    }
    return restrictedSecretService;
  }

  /**
   * Create a restricted require function that only allows modules
   * declared in the plugin's manifest (dependencies field) + Node.js built-ins.
   */
  _createRestrictedRequire(baseRequire, manifest, source = 'bundled') {
    const allowedDeps = new Set(manifest.dependencies || []);
    const self = this;

    // Plumbing: every plugin gets these. None of them can start a process, open a
    // socket, or reach outside the plugin's own work.
    const builtins = new Set([
      'path', 'fs', 'fs/promises', 'os', 'crypto', 'events', 'stream',
      'url', 'util', 'zlib', 'buffer', 'string_decoder', 'timers', 'assert',
      'querystring',
    ]);

    // Process and network primitives. A bundled plugin is app code and gets them;
    // an external plugin has to declare them, so "the manifest lists what this
    // plugin can do" stops being decorative. Not a sandbox (the backend still
    // runs in-process — see #289 follow-up), but it makes escalation visible.
    const privileged = new Set([
      'child_process', 'net', 'http', 'https', 'tls', 'dns', 'dgram', 'worker_threads',
    ]);

    const normalize = (name) => (typeof name === 'string' && name.startsWith('node:'))
      ? name.slice('node:'.length)
      : name;

    return function restrictedRequire(moduleName) {
      const name = normalize(moduleName);
      if (builtins.has(name)) return baseRequire(moduleName);

      if (privileged.has(name)) {
        if (source === 'bundled' || allowedDeps.has(name)) return baseRequire(moduleName);
        self.logger.warn(`[PluginManager] External plugin blocked from privileged builtin: ${name}`);
        throw new Error(
          `Module "${name}" is a privileged builtin — declare it in manifest.dependencies to use it`,
        );
      }

      if (allowedDeps.has(name) || allowedDeps.has(moduleName)) return baseRequire(moduleName);
      self.logger.warn(`[PluginManager] Plugin blocked from requiring undeclared module: ${moduleName}`);
      throw new Error(`Module "${moduleName}" is not allowed — add it to manifest dependencies`);
    };
  }

  /**
   * Create a restricted runtimeAPI that only allows registering connectors
   * for the plugin's declared profileType.
   */
  _createRestrictedRuntime(runtimeAPIGetter, manifest) {
    const allowedProfileType = manifest.profileType;
    const self = this;

    return {
      registerConnector(type, factory) {
        if (type !== allowedProfileType) {
          self.logger.warn(`[PluginManager] Plugin blocked from registering connector for type "${type}" (declared: ${allowedProfileType})`);
          return;
        }
        const api = typeof runtimeAPIGetter === 'function' ? runtimeAPIGetter() : runtimeAPIGetter;
        if (api) {
          api.registerConnector(type, factory);
        }
      },
      registerConfigResolver(type, resolver) {
        if (type !== allowedProfileType) {
          self.logger.warn(`[PluginManager] Plugin blocked from registering config resolver for type "${type}" (declared: ${allowedProfileType})`);
          return;
        }
        const api = typeof runtimeAPIGetter === 'function' ? runtimeAPIGetter() : runtimeAPIGetter;
        if (api && typeof api.registerConfigResolver === 'function') {
          api.registerConfigResolver(type, resolver);
        }
      },
      // Pass through other methods as-is (they're read-only or scoped)
      getApprovalManager() {
        const api = typeof runtimeAPIGetter === 'function' ? runtimeAPIGetter() : runtimeAPIGetter;
        return api?.getApprovalManager?.() || null;
      },
    };
  }

  /**
   * Get all IPC channels declared by enabled plugins.
   */
  getAllIpcChannels() {
    const channels = {send: [], invoke: [], on: []};

    for (const [, plugin] of this.plugins) {
      if (!plugin.manifest.enabled) continue;
      const ipc = plugin.manifest.ipc || {};
      if (ipc.send) channels.send.push(...ipc.send);
      if (ipc.invoke) channels.invoke.push(...ipc.invoke);
      if (ipc.on) channels.on.push(...ipc.on);
    }

    channels.send = [...new Set(channels.send)];
    channels.invoke = [...new Set(channels.invoke)];
    channels.on = [...new Set(channels.on)];

    return channels;
  }

  /**
   * Write merged manifest to BOTH locations so preload.js can read it.
   * - Bundled location: plugins/generated-plugin-manifest.json (for dev mode)
   * - External location: ~/.yaet/plugins/generated-plugin-manifest.json (for production)
   */
  writeMergedManifest() {
    const merged = {
      version: 1,
      plugins: {},
      ipc: this.getAllIpcChannels(),
    };

    for (const [id, plugin] of this.plugins) {
      if (!plugin.manifest.enabled) continue;
      const ipc = plugin.manifest.ipc || {};
      const frontend = plugin.manifest.frontend || {};
      // Compute frontend entry path relative to app root (for dynamic import)
      let frontendEntryPath = '';
      if (frontend.entry) {
        const pluginDir = path.join(plugin.baseDir, id);
        const entryAbs = path.resolve(pluginDir, frontend.entry);
        const appRoot = path.join(this.appRoot, '..');
        frontendEntryPath = path.relative(appRoot, entryAbs).replace(/\\/g, '/');
      }
      merged.plugins[id] = {
        name: plugin.manifest.name,
        version: plugin.manifest.version,
        category: plugin.manifest.category,
        profileType: plugin.manifest.profileType,
        source: plugin.source,
        openNewTab: plugin.manifest.openNewTab !== false,
        frontendEntry: frontendEntryPath,
        // The host mounts external plugin UI from these two names (#289): the
        // iframe needs the element the plugin defines, not its source path.
        frontend: {
          entry: frontend.entry || '',
          profileFormElement: frontend.profileFormElement || '',
          sessionElement: frontend.sessionElement || '',
        },
        ipcChannels: {
          send: ipc.send || [],
          invoke: ipc.invoke || [],
          on: ipc.on || [],
        },
        // The renderer builds the auth section from these two lists: without
        // them `hasExternalPluginAuth()` is false and a plugin that needs
        // credentials (WebDAV/S3/SPICE all declare login/secret) gets no auth
        // form at all - the profile is then saved without a password.
        supportedAuthTypes: plugin.manifest.supportedAuthTypes || [],
        secretTypes: plugin.manifest.secretTypes || [],
      };
    }

    const content = JSON.stringify(merged, null, 2);

    // Write to bundled location (for dev mode)
    const bundledPath = path.join(this.bundledDir, 'generated-plugin-manifest.json');
    this._writeIfDirExists(bundledPath, content);

    // Write to external location as well; this copy is regenerated on every
    // start, so a hand-edited one is overwritten before anything reads it.
    const externalDir = getAppConfigPath();
    if (!fs.existsSync(externalDir)) {
      fs.mkdirSync(externalDir, {recursive: true});
    }
    const externalPath = path.join(externalDir, 'plugins', 'generated-plugin-manifest.json');
    const extDir = path.dirname(externalPath);
    if (!fs.existsSync(extDir)) {
      fs.mkdirSync(extDir, {recursive: true});
    }
    fs.writeFileSync(externalPath, content, 'utf-8');

    this.logger.info(`[PluginManager] Wrote merged manifest`);
  }

  _writeIfDirExists(filePath, content) {
    const dir = path.dirname(filePath);
    if (fs.existsSync(dir)) {
      try {
        fs.writeFileSync(filePath, content, 'utf-8');
      } catch (err) {
        this.logger.warn(`[PluginManager] Could not write manifest to ${filePath}: ${err.message}`);
      }
    }
  }

  /**
   * Get all discovered plugins (for the plugin manager UI).
   */
  /**
   * Union of the ipc declarations of the *bundled* plugins.
   *
   * The sandboxed preload asks for this synchronously so a bundled plugin's
   * frontend (which runs in the app document) can send its channels. External
   * plugins are excluded on purpose: their UI runs in a `yaet-plugin://` frame
   * and reaches main through `plugins.rpc` only (#289).
   */
  bundledIpcChannels() {
    const channels = { send: [], invoke: [], on: [] };
    for (const [, plugin] of this.plugins) {
      if (!plugin || plugin.source !== 'bundled') continue;
      const manifest = plugin.manifest || {};
      if (manifest.enabled === false) continue;
      const ipc = manifest.ipc || {};
      for (const kind of ['send', 'invoke', 'on']) {
        for (const channel of ipc[kind] || []) {
          if (!channels[kind].includes(channel)) channels[kind].push(channel);
        }
      }
    }
    return channels;
  }

  getPluginList() {
    const list = [];
    for (const [id, plugin] of this.plugins) {
      list.push({
        id,
        name: plugin.manifest.name,
        version: plugin.manifest.version,
        description: plugin.manifest.description,
        category: plugin.manifest.category,
        profileType: plugin.manifest.profileType,
        enabled: plugin.manifest.enabled,
        loaded: plugin.loaded,
        source: plugin.source,
        sandboxed: !!plugin.sandboxed,
      });
    }
    return list;
  }

  /**
   * Generate manifest-hashes.json for all bundled plugins.
   * Run this after modifying any bundled plugin manifest.
   * Can be called from CLI: node -e "require('./pluginHost').generateBundledHashes(__dirname, console)"
   */
  generateBundledHashes() {
    const hashes = {};
    if (!fs.existsSync(this.bundledDir)) return hashes;

    const entries = fs.readdirSync(this.bundledDir, {withFileTypes: true});
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const manifestPath = path.join(this.bundledDir, entry.name, 'manifest.json');
      if (!fs.existsSync(manifestPath)) continue;
      try {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
        if (manifest.id) {
          hashes[manifest.id] = this._computeManifestHash(manifest);
        }
      } catch {}
    }

    const hashesPath = path.join(this.bundledDir, 'manifest-hashes.json');
    fs.writeFileSync(hashesPath, JSON.stringify(hashes, null, 2), 'utf-8');
    this.logger.info(`[PluginManager] Generated bundled manifest hashes: ${Object.keys(hashes).length} plugins`);
    return hashes;
  }
}

module.exports = {PluginManager};
