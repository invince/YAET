/**
 * Telnet Terminal Plugin - Backend Entry
 *
 * Migrated from src-electron/adapter/ipc/terminal/telnetHandler.js
 */
const { TelnetSession } = require('./telnet.connector');

const ID = 'telnet-terminal';
const PROFILE_TYPES = ['TELNET_TERMINAL'];

/**
 * Capability: how to build a TELNET_TERMINAL. No Electron, no IPC.
 *
 * Proxy tunnelling is a runtime service (stateful), so it is injected by the
 * composition root through the plugin context instead of being required from
 * `runtime/services/**` (2027 layering rule; GitHub #273). Accepts either an
 * instance or a `(log) => instance` factory; the connector resolves it.
 */
function sessionOpts(ctx) {
  return { proxyTunnel: (ctx && ctx.proxyTunnel) || null };
}

function createConnector(ctx) {
  const opts = sessionOpts(ctx);
  return (log, config) => new TelnetSession(log, config, opts);
}

function createRoutes(context) {
  const { ipcMain, logger, sessionRegistry, terminalMap, runtimeAPI } = context;
  const opts = sessionOpts(context);

  const api = typeof runtimeAPI === 'function' ? runtimeAPI() : runtimeAPI;
  if (api) {
    api.registerConnector('TELNET_TERMINAL', (log, config) => {
      return new TelnetSession(log, config, opts);
    });
    api.registerConfigResolver('TELNET_TERMINAL', (connProfile, { secretId, secretRepo }) => {
      const config = {
        host: connProfile.host,
        port: connProfile.port || 23,
        negotiationMandatory: false,
        timeout: 15000,
        loginPrompt: /[Ll]ogin|[Uu]ser(|name)[:\s]*$/i,
        passwordPrompt: /[Pp]ass(word|wd)?[:\s]*$/i,
      };
      const sid = secretId || connProfile.secretId;
      if (connProfile.authType === 'login' || connProfile.authType === 'LOGIN') {
        config.username = connProfile.login;
        config.password = connProfile.password;
      } else if ((connProfile.authType === 'secret' || connProfile.authType === 'SECRET' || secretId) && sid) {
        const secrets = typeof secretRepo === 'function' ? secretRepo() : secretRepo;
        if (secrets && secrets.secrets) {
          const secret = secrets.secrets.find(s => s.id === sid);
          if (secret) {
            if (secret.secretType === 'LOGIN_PASSWORD' || secret.secretType === 'login_password') {
              config.username = secret.login;
              config.password = secret.password;
            } else if (secret.secretType === 'PASSWORD_ONLY' || secret.secretType === 'password_only') {
              config.password = secret.password;
              if (secret.login) config.username = secret.login;
            }
          }
        }
      } else if (connProfile.login) {
        config.username = connProfile.login;
      }
      return config;
    });
  }

  ipcMain.on('session.open.terminal.telnet', async (event, data) => {
    const session = new TelnetSession(logger, null, opts);

    session.on('output', ({ data: output }) => {
      event.sender.send('terminal.output', { id: data.id, data: output });
    });

    session.on('error', ({ error }) => {
      event.sender.send('error', { category: 'telnet', id: data.id, error });
    });

    try {
      let proxy = null;
      if (data.proxyId && context.proxyService) {
        const proxies = typeof context.proxyService === 'function'
          ? context.proxyService() : context.proxyService;
        if (proxies?.proxies) {
          proxy = proxies.proxies.find(p => p.id === data.proxyId);
        }
      }

      const secretRepo = typeof context.secretService === 'function'
        ? context.secretService() : context.secretService;

      await session.connect({
        ...data.config,
        proxy,
        secretRepo,
      });

      if (terminalMap) {
        terminalMap.set(data.id, {
          type: 'telnet',
          process: session.client,
          callback: (input) => session.write(input),
          resize: (cols, rows) => { /* telnet doesn't support pty resize */ },
          close: () => { try { session.close(); } catch { /* ignore */ } },
        });
      }

      const registry = typeof sessionRegistry === 'function'
        ? sessionRegistry() : sessionRegistry;
      if (registry) registry.register(data.id, 'telnet', 'user', session);
    } catch (error) {
      event.sender.send('error', {
        category: 'telnet',
        id: data.id,
        error: error.message,
      });
    }
  });

  ipcMain.on('session.close.terminal.telnet', (event, data) => {
    const registry = typeof sessionRegistry === 'function'
      ? sessionRegistry() : sessionRegistry;
    const entry = registry?.get(data.id);
    if (entry?.session) entry.session.close();
    registry?.unregister(data.id);
  });

  logger.info('[telnet-terminal] Plugin registered');
}

module.exports = { id: ID, profileTypes: PROFILE_TYPES, createConnector, createRoutes };
