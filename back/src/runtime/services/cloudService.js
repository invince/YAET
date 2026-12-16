const path = require('path');
const crypto = require('crypto');
const { promises: fsPromise } = require('fs');
const { tmpdir } = require('os');
const { simpleGit } = require('simple-git');
const { ProxyService } = require('./proxyService');
const { APP_CONFIG_PATH, SETTINGS_JSON, PROFILES_JSON, SECRETS_JSON, PROXIES_JSON, TUNNELS_JSON } = require('./configService');

const GIT_FOLDER = 'git';
const BACKUP_FOLDER = 'backup';

/** Strategies (E2): what to do when a file exists on both sides with different content. */
const STRATEGY_FAIL_ON_DIVERGE = 'fail-on-diverge'; // default: refuse, report plan
const STRATEGY_FORCE_LOCAL = 'force-local'; // upload: local wins (remote contents replaced)
const STRATEGY_FORCE_REMOTE = 'force-remote'; // download: remote wins (locals replaced, backed up first)

function hashContent(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function hashFileIfExists(filePath) {
  try {
    return hashContent(await fsPromise.readFile(filePath));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

function backupStamp(now = new Date()) {
  return now.toISOString().replace(/[:.]/g, '-');
}

function maskUrl(url) {
  return url.replace(/\/\/([^:]+):([^@]+)@/, '//$1:****@');
}

function maskError(err, password) {
  if (!password) return err.message || String(err);
  return String(err.message || err).replace(new RegExp(password.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), '****');
}

async function createAskpassScript(login, password) {
  const script = `#!/bin/sh
case "$1" in
  *Username*) echo '${login.replace(/'/g, "'\\''")}' ;;
  *Password*) echo '${password.replace(/'/g, "'\\''")}' ;;
esac`;
  const scriptPath = path.join(tmpdir(), `git-askpass-${Date.now()}.sh`);
  await fsPromise.writeFile(scriptPath, script, { mode: 0o700 });
  return scriptPath;
}

async function removeAskpassScript(scriptPath) {
  try { await fsPromise.unlink(scriptPath); } catch {}
}

// simple-git replaces the child environment with whatever `.env()` receives and
// rejects ambient editor/config variables (EDITOR, GIT_CONFIG_*, ...). Pass a
// minimal allowlist that still lets git run and find its config/temp dirs.
const GIT_ENV_PASSTHROUGH = [
  'PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'SYSTEMROOT', 'windir',
  'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LANGUAGE',
  'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES', 'SSH_AUTH_SOCK',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
  'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME', 'USERDOMAIN',
  'PROGRAMDATA',
];

function buildGitEnv(askpassScript) {
  const env = { GIT_ASKPASS: askpassScript };
  for (const key of GIT_ENV_PASSTHROUGH) {
    if (process.env[key] !== undefined) env[key] = String(process.env[key]);
  }
  return env;
}

class CloudService {
  constructor(log) {
    this.log = log;
    this.proxyService = new ProxyService(log);
  }

  getJsonFilesForCloud(items) {
    if (!items) return [];
    const result = [];
    for (const item of items) {
      if (item.toLowerCase() === 'Setting'.toLowerCase()) {
        result.push(path.join(APP_CONFIG_PATH, SETTINGS_JSON));
      }
      if (item.toLowerCase() === 'Profile'.toLowerCase()) {
        result.push(path.join(APP_CONFIG_PATH, PROFILES_JSON));
      }
      if (item.toLowerCase() === 'Secret'.toLowerCase()) {
        result.push(path.join(APP_CONFIG_PATH, SECRETS_JSON));
      }
      if (item.toLowerCase() === 'Proxy'.toLowerCase()) {
        result.push(path.join(APP_CONFIG_PATH, PROXIES_JSON));
      }
      if (item.toLowerCase() === 'Tunnel'.toLowerCase()) {
        result.push(path.join(APP_CONFIG_PATH, TUNNELS_JSON));
      }
    }
    return result;
  }

  /**
   * Fresh-clone the remote into the git working folder. Caller owns cleanup:
   * removeAskpassScript(askpassScript) in finally; the clone folder itself is
   * wiped at the start of the next operation (existing behaviour).
   */
  async _cloneRemote(cloudSettings, proxyRepo, secretRepo) {
    const askpassScript = await createAskpassScript(cloudSettings.login || '', cloudSettings.password || '');
    const gitAbsDir = path.join(APP_CONFIG_PATH, GIT_FOLDER);
    await fsPromise.rm(gitAbsDir, { recursive: true, force: true });
    // NB: simple-git >=4 guards GIT_ASKPASS twice: the environment guard needs
    // allowEnvironment, and the argv-parser guard needs unsafe.allowUnsafeAskPass.
    // The askpass script is ours (0700, tmpdir), so opt in to both.
    const git = simpleGit({
      unsafe: { allowUnsafeAskPass: true },
      allowEnvironment: ['GIT_ASKPASS'],
    }).env(buildGitEnv(askpassScript));

    let proxy = null;
    if (cloudSettings.proxyId && proxyRepo) {
      const proxies = proxyRepo();
      proxy = proxies?.proxies?.find(p => p.id === cloudSettings.proxyId);
    }
    const proxyUrl = proxy ? this.proxyService.getProxyUrl(proxy, secretRepo) : null;

    const cloneOptions = [];
    if (proxyUrl) cloneOptions.push('-c', `http.proxy=${proxyUrl}`);
    await git.clone(cloudSettings.url, gitAbsDir, cloneOptions);
    if (proxyUrl) {
      await git.cwd(gitAbsDir);
      await git.addConfig('http.proxy', proxyUrl);
    }
    return { git, gitAbsDir, askpassScript };
  }

  /** Per-file local-vs-remote comparison against an existing clone. */
  async _computePlan(cloudSettings, gitAbsDir) {
    const jsonFiles = this.getJsonFilesForCloud(cloudSettings.items);
    const files = [];
    for (const localPath of jsonFiles) {
      const name = path.basename(localPath);
      const localHash = await hashFileIfExists(localPath);
      const remoteHash = await hashFileIfExists(path.join(gitAbsDir, name));
      let state;
      if (localHash && remoteHash) state = localHash === remoteHash ? 'identical' : 'diverged';
      else if (localHash) state = 'local-only';
      else if (remoteHash) state = 'remote-only';
      else state = 'both-missing';
      files.push({ name, localPath, state, localHash, remoteHash });
    }
    return {
      files,
      diverged: files.filter(f => f.state === 'diverged').map(f => f.name),
    };
  }

  /**
   * Read-only sync plan (E2): clone, compare, clean up. Throws on clone
   * failure (callers that need the {succeed, ok, ko} envelope use
   * upload/download, which catch).
   */
  async plan(cloudSettings, proxyRepo, secretRepo) {
    if (!cloudSettings) throw new Error('no cloud setting found');
    const { gitAbsDir, askpassScript } = await this._cloneRemote(cloudSettings, proxyRepo, secretRepo);
    try {
      return await this._computePlan(cloudSettings, gitAbsDir);
    } finally {
      await removeAskpassScript(askpassScript);
      await fsPromise.rm(gitAbsDir, { recursive: true, force: true });
    }
  }

  async upload(cloudSettings, proxyRepo, secretRepo, options = {}) {
    const response = { succeed: false, ok: [], ko: [] };

    if (!cloudSettings) {
      response.ko.push('no cloud setting found');
      return response;
    }

    const strategy = options.strategy || STRATEGY_FAIL_ON_DIVERGE;
    let askpassScript = null;
    try {
      const { git, gitAbsDir, askpassScript: script } = await this._cloneRemote(cloudSettings, proxyRepo, secretRepo);
      askpassScript = script;
      const jsonFiles = this.getJsonFilesForCloud(cloudSettings.items);

      // E2: never silently overwrite the other side. A file that exists on
      // both sides with different content is a *decision*, not a sync step.
      const plan = await this._computePlan(cloudSettings, gitAbsDir);
      if (plan.diverged.length && strategy !== STRATEGY_FORCE_LOCAL) {
        response.ko.push(`diverged files (choose force-local to overwrite the remote): ${plan.diverged.join(', ')}`);
        response.plan = plan;
        response.requiresDecision = true;
        return response;
      }

      this.log.info('Synchronizing JSON files...');
      const filesInRepo = await fsPromise.readdir(gitAbsDir);
      const fileToPush = jsonFiles.map(filePath => path.basename(filePath));

      for (const file of filesInRepo) {
        if (!fileToPush.includes(file) && file !== '.git') {
          const filePathToDelete = path.join(gitAbsDir, file);
          await fsPromise.rm(filePathToDelete, { recursive: true, force: true });
          response.ok.push('-' + file);
        }
      }

      for (const jsonFilePath of jsonFiles) {
        const fileName = path.basename(jsonFilePath);
        const destinationFilePath = path.join(gitAbsDir, fileName);
        try {
          await fsPromise.copyFile(jsonFilePath, destinationFilePath);
          response.ok.push('+' + fileName);
        } catch (err) {
          if (err.code === 'ENOENT') {
            this.log.warn(`File not found (skipping upload): ${fileName}`);
          } else {
            throw err;
          }
        }
      }

      // E2 symmetry: a download backs up the local files it replaces, but an
      // upload replaces the *remote* ones. Before overwriting a diverged
      // remote, tag its current tip and push the tag FIRST, so the previous
      // remote state is a named ref even if the branch push later fails.
      if (plan.diverged.length && strategy === STRATEGY_FORCE_LOCAL) {
        const tagName = `yaet-backup-${backupStamp()}`;
        await git.cwd(gitAbsDir);
        await git.addTag(tagName);
        await git.push('origin', tagName);
        response.ok.push('tag ' + tagName);
        this.log.info(`Tagged pre-overwrite remote state as ${tagName}`);
      }

      this.log.info('Committing and pushing changes...');
      await git.cwd(gitAbsDir);
      await git.add('.');
      await git.commit('Sync JSON files');
      await git.push('origin', 'main');
      response.ok.push('pushed');

    } catch (error) {
      const masked = maskError(error, cloudSettings.password);
      this.log.error('Error during upload:', masked);
      response.ko.push(masked);
      return response;
    } finally {
      if (askpassScript) await removeAskpassScript(askpassScript);
    }
    response.succeed = true;
    return response;
  }

  async download(cloudSettings, proxyRepo, secretRepo, options = {}) {
    const response = { succeed: false, ok: [], ko: [] };

    if (!cloudSettings) {
      response.ko.push('no cloud setting found');
      return response;
    }

    const strategy = options.strategy || STRATEGY_FAIL_ON_DIVERGE;
    let askpassScript = null;
    try {
      const { gitAbsDir, askpassScript: script } = await this._cloneRemote(cloudSettings, proxyRepo, secretRepo);
      askpassScript = script;
      const jsonFiles = this.getJsonFilesForCloud(cloudSettings.items);

      // E2: same rule as upload, mirrored. Local files that differ from the
      // remote are not replaced without force-remote.
      const plan = await this._computePlan(cloudSettings, gitAbsDir);
      if (plan.diverged.length && strategy !== STRATEGY_FORCE_REMOTE) {
        response.ko.push(`diverged files (choose force-remote to replace the local ones): ${plan.diverged.join(', ')}`);
        response.plan = plan;
        response.requiresDecision = true;
        return response;
      }

      // Back up under a timestamped folder instead of wiping the previous
      // backup: "restore the last good copy" must survive repeated syncs.
      const backupAbsDir = path.join(APP_CONFIG_PATH, BACKUP_FOLDER, backupStamp());
      this.log.info(`Backing up JSON files to ${backupAbsDir}...`);
      await fsPromise.mkdir(backupAbsDir, { recursive: true });

      const restore = []; // { target, backup } for rollback on a partial failure
      for (const file of jsonFiles) {
        const fileName = path.basename(file);
        const backupFilePath = path.join(backupAbsDir, fileName);
        try {
          await fsPromise.copyFile(file, backupFilePath);
          restore.push({ target: file, backup: backupFilePath });
        } catch (err) {
          if (err.code === 'ENOENT') {
            this.log.warn(`File not found (skipping): ${fileName}`);
          } else {
            throw err;
          }
        }
      }

      this.log.info('Replacing JSON files ...');
      for (const file of jsonFiles) {
        const fileName = path.basename(file);
        const gitFilePath = path.join(gitAbsDir, fileName);
        try {
          await fsPromise.access(gitFilePath);
          await fsPromise.copyFile(gitFilePath, file);
          response.ok.push('<->' + fileName);
        } catch (err) {
          if (err.code === 'ENOENT') {
            this.log.warn(`File not found in Git repo (skipping): ${fileName}`);
          } else {
            throw err;
          }
        }
      }
    } catch (error) {
      // Roll back whatever was already replaced so a failed download never
      // leaves a half-old/half-new profile/secret set (the files are coupled:
      // profiles reference secret ids).
      try {
        const stampDir = path.join(APP_CONFIG_PATH, BACKUP_FOLDER);
        const latest = (await fsPromise.readdir(stampDir)).sort().pop();
        if (latest) {
          const dir = path.join(stampDir, latest);
          for (const name of await fsPromise.readdir(dir)) {
            await fsPromise.copyFile(path.join(dir, name), path.join(APP_CONFIG_PATH, name));
          }
          response.ko.push(`rolled back from ${dir}`);
        }
      } catch (rollbackErr) {
        response.ko.push(`rollback failed: ${rollbackErr.message}`);
      }
      const masked = maskError(error, cloudSettings.password);
      this.log.error('Error:', masked);
      response.ko.push(masked);
      return response;
    } finally {
      if (askpassScript) await removeAskpassScript(askpassScript);
    }
    response.succeed = true;
    return response;
  }
}

module.exports = { CloudService };
