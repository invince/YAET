/**
 * `yaet upgrade [--check] [--channel stable|beta]` — upgrade a headless CLI install.
 *
 * Layouts:
 *   - AppImage install (created by install.sh):
 *       ~/.local/bin/YetAnotherElectronTerm.AppImage — replaced in place
 *       (download to a temp file in the same dir, chmod +x, atomic rename).
 *   - /opt system install (deb/rpm): cannot replace itself (needs root + apt),
 *       so it resolves the .deb matching this machine's arch and prints the two
 *       commands to run. Nothing is downloaded or executed.
 *   - source checkout: suggests running install.sh.
 *
 * Current version is read from the package manifest (works inside the asar).
 * Latest release comes from the GitHub API of the release repo, same repo
 * install.sh uses. Asset resolution mirrors install.sh: a direct
 * browser_download_url ending in .AppImage, falling back to the `path:` line
 * inside latest-linux.yml (electron-updater artifact naming); the .deb is
 * picked by architecture (`_amd64.deb` / `_arm64.deb`).
 *
 * --check only compares versions and reports; never downloads.
 *
 * Electron/Chromium switches (`--no-sandbox`, `--ozone-platform=headless`, …)
 * are ignored rather than rejected: when the app runs as root Electron refuses
 * to start without `--no-sandbox`, and that flag arrives here with the rest of
 * argv.
 *
 * Exit codes: 0 up to date or upgraded, 1 error, 2 update available but this
 * layout needs a manual step (the commands are printed).
 */
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');

const RELEASE_REPO = 'invince/YAET-RELEASE';
const APPIMAGE_PATH = path.join(os.homedir(), '.local', 'bin', 'YetAnotherElectronTerm.AppImage');
const OPT_BINARY = '/opt/YetAnotherElectronTerm/yet-another-electron-term';
const OPT_ASAR = path.join(OPT_BINARY, '..', 'resources', 'app.asar');

/** Exit code meaning "an update exists, but run these commands yourself". */
const EXIT_MANUAL = 2;

function loadCurrentVersion() {
  // back/src/adapter/cli/commands/upgrade.js -> <root>/package.json (also inside asar)
  const manifest = path.join(__dirname, '..', '..', '..', '..', '..', 'package.json');
  const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  return String(pkg.version || '');
}

/** Split a version into its numeric core and optional prerelease identifiers. */
function parseVersion(v) {
  const s = String(v).trim().replace(/^v/i, '').split('+')[0];
  const dash = s.indexOf('-');
  const core = dash === -1 ? s : s.slice(0, dash);
  const pre = dash === -1 ? null : s.slice(dash + 1);
  const nums = core.split('.').map((n) => parseInt(n, 10));
  return {
    core: [0, 1, 2].map((i) => (Number.isFinite(nums[i]) ? nums[i] : 0)),
    pre: pre ? pre.split('.') : null,
  };
}

/**
 * Compare dotted numeric versions ("7.6.0"), honouring semver prerelease
 * ordering so beta builds order correctly: `8.2.0-beta.1` < `8.2.0-beta.2`
 * < `8.2.0`, while still being greater than `8.1.0`.
 */
function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  for (let i = 0; i < 3; i++) {
    if (pa.core[i] !== pb.core[i]) return pa.core[i] - pb.core[i];
  }
  // Same core: a release outranks a prerelease; two prereleases order by identifier.
  if (!pa.pre && !pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    if (pa.pre[i] === undefined) return -1; // shorter identifier list is smaller
    if (pb.pre[i] === undefined) return 1;
    const x = pa.pre[i];
    const y = pb.pre[i];
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) {
      const d = parseInt(x, 10) - parseInt(y, 10);
      if (d !== 0) return d;
    } else if (nx) {
      return -1; // numeric identifiers sort before alphanumeric
    } else if (ny) {
      return 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

/**
 * Split our own flags from the Electron/Chromium switches that ride along.
 * Unknown *positional* tokens are still an error, so a typo like `upgrad`
 * doesn't silently do nothing.
 */
function parseUpgradeArgs(argv) {
  const args = argv || [];
  let checkOnly = false;
  let channel = 'stable';
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--check') {
      checkOnly = true;
      continue;
    }
    let value;
    if (a === '--channel') {
      value = args[++i];
      if (value === undefined) throw new Error('--channel requires a value (stable|beta)');
    } else if (a.startsWith('--channel=')) {
      value = a.slice('--channel='.length);
    }
    if (value !== undefined) {
      const v = String(value).toLowerCase();
      if (v !== 'stable' && v !== 'beta') throw new Error(`Unknown channel: ${value}`);
      channel = v;
      continue;
    }
    if (a.startsWith('-')) continue; // --no-sandbox, --ozone-platform=…, etc.
    throw new Error(`Unknown option: ${a}`);
  }
  return { checkOnly, channel };
}

/** deb arch suffix for this machine, or null when there is no such asset. */
function debArch(arch = process.arch) {
  if (arch === 'x64') return 'amd64';
  if (arch === 'arm64') return 'arm64';
  return null;
}

/** Pick the release asset for `_<arch>.deb`, preferring the exact arch. */
function pickDebAssetUrl(assets, arch = process.arch) {
  const want = debArch(arch);
  const names = (assets || []).map((a) => ({ name: a.name || '', url: a.browser_download_url }));
  if (want) {
    const exact = names.find((a) => new RegExp(`_${want}\\.deb$`, 'i').test(a.name));
    if (exact) return exact.url;
  }
  return null;
}

/**
 * https GET following redirects; resolve(Buffer) for raw, resolve(String)
 * when a text encoding is given.
 */
function httpsGet(url, encoding = null, maxRedirects = 5) {
  return new Promise((resolve, reject) => {
    const request = (target, left) => {
      https.get(target, { headers: { 'User-Agent': 'YAET-CLI' } }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          if (left <= 0) return reject(new Error('too many redirects'));
          res.resume();
          const next = new URL(res.headers.location, target).toString();
          return request(next, left - 1);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode} for ${target}`));
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          resolve(encoding ? buf.toString(encoding) : buf);
        });
        res.on('error', reject);
      }).on('error', reject);
    };
    request(url, maxRedirects);
  });
}

/** Resolve the download URLs for one GitHub release object. */
async function resolveRelease(json, channel = 'stable') {
  if (!json || !json.tag_name) throw new Error(`no releases found for ${RELEASE_REPO}`);
  const tag = String(json.tag_name);
  const version = tag.replace(/^v/, '');
  const assets = json.assets || [];
  let appimageUrl = assets
    .map((a) => a.browser_download_url)
    .find((u) => /\.AppImage$/i.test(u)) || null;
  if (!appimageUrl) {
    // Fallback used by install.sh: resolve the artifact name from the channel
    // manifest (electron-updater), then build the download URL.
    const candidates = [channel === 'beta' ? 'beta-linux.yml' : 'latest-linux.yml', 'latest-linux.yml', 'beta-linux.yml'];
    const ymlAsset = assets.find((a) => candidates.includes(String(a.name || '')));
    if (ymlAsset) {
      const yml = await httpsGet(ymlAsset.browser_download_url, 'utf8');
      const file = (yml.match(/^path:\s*(\S+)\s*$/m) || [])[1];
      if (file) appimageUrl = `https://github.com/${RELEASE_REPO}/releases/download/${tag}/${file}`;
    }
  }
  return {
    tag,
    version,
    appimageUrl,
    debUrl: pickDebAssetUrl(assets),
  };
}

async function fetchLatestRelease(channel = 'stable') {
  if (channel === 'beta') {
    // `/releases/latest` excludes prereleases, so beta lists them and picks the
    // highest overall. Including stable entries lets a beta user move onto a
    // newer stable release once its core version catches up.
    const url = `https://api.github.com/repos/${RELEASE_REPO}/releases?per_page=30`;
    const list = JSON.parse(await httpsGet(url, 'utf8'));
    if (!Array.isArray(list)) throw new Error(`no releases found for ${RELEASE_REPO}`);
    const usable = list.filter((r) => r && r.tag_name && !r.draft);
    if (!usable.length) throw new Error(`no releases found for ${RELEASE_REPO}`);
    usable.sort((a, b) =>
      compareVersions(String(b.tag_name).replace(/^v/, ''), String(a.tag_name).replace(/^v/, '')));
    return resolveRelease(usable[0], channel);
  }
  const url = `https://api.github.com/repos/${RELEASE_REPO}/releases/latest`;
  const json = JSON.parse(await httpsGet(url, 'utf8'));
  return resolveRelease(json, channel);
}

function detectInstall() {
  if (fs.existsSync(APPIMAGE_PATH)) return { kind: 'appimage', target: APPIMAGE_PATH };
  if (fs.existsSync(OPT_BINARY)) return { kind: 'system', target: OPT_BINARY };
  return { kind: 'none', target: null };
}

function replaceAppImage(target, data) {
  // Atomic-ish replace: write a temp file in the same dir, chmod, rename.
  const tmp = `${target}.upgrade-tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o755 });
  fs.chmodSync(tmp, 0o755);
  fs.renameSync(tmp, target);
}

/** Commands to hand the user for a layout we cannot replace ourselves. */
function debInstallHint(debUrl) {
  const file = path.basename(new URL(debUrl).pathname);
  const dest = `/tmp/${file}`;
  return [
    `  curl -fL -o ${dest} ${debUrl}`,
    `  sudo apt-get install -y ${dest}     # or: sudo dpkg -i ${dest}`,
  ];
}

async function runUpgrade(argv) {
  const { checkOnly, channel } = parseUpgradeArgs(argv);

  const current = loadCurrentVersion();
  const install = detectInstall();
  console.log(`current version: ${current}`);
  console.log(`update channel: ${channel}`);
  console.log(`install layout: ${install.kind}${install.target ? ` (${install.target})` : ''}`);

  if (install.kind === 'none') {
    console.error('No installed YAET binary found (looked in /opt/YetAnotherElectronTerm and ~/.local/bin).');
    console.error('For a fresh install, run: curl -fsSL https://raw.githubusercontent.com/invince/YAET/master/install.sh | bash');
    throw new Error('nothing to upgrade');
  }

  const latest = await fetchLatestRelease(channel);
  console.log(`latest release: ${latest.tag}`);

  const newer = compareVersions(latest.version, current) > 0;
  if (!newer) {
    console.log('already up to date.');
    return 0;
  }

  if (install.kind === 'system') {
    // deb/rpm install: replacing /opt needs root and the package manager.
    // Print the exact command instead of half-doing it.
    if (fs.existsSync(OPT_ASAR)) console.log(`asar readable: ${OPT_ASAR}`);
    console.log(`update available: ${current} -> ${latest.version}`);
    if (!latest.debUrl) {
      throw new Error(`release ${latest.tag} has no .deb asset for ${process.arch}`);
    }
    console.log('');
    console.log('this is a /opt (deb/rpm) install — it cannot replace itself.');
    console.log('reinstall with:');
    for (const line of debInstallHint(latest.debUrl)) console.log(line);
    console.log('');
    console.log(`(AppImage installs self-upgrade: curl -fsSL https://raw.githubusercontent.com/invince/YAET/master/install.sh | bash)`);
    return EXIT_MANUAL;
  }

  if (!latest.appimageUrl) throw new Error(`release ${latest.tag} has no .AppImage asset`);
  if (checkOnly) {
    console.log(`update available: ${current} -> ${latest.version} (${latest.appimageUrl})`);
    console.log('re-run without --check to download and install.');
    return 0;
  }

  console.log(`downloading ${latest.appimageUrl} ...`);
  const data = await httpsGet(latest.appimageUrl);
  replaceAppImage(install.target, data);
  console.log(`installed ${latest.version} at ${install.target}`);
  return 0;
}

module.exports = {
  runUpgrade,
  loadCurrentVersion,
  compareVersions,
  parseVersion,
  parseUpgradeArgs,
  debArch,
  pickDebAssetUrl,
  debInstallHint,
  resolveRelease,
  fetchLatestRelease,
  detectInstall,
  replaceAppImage,
  RELEASE_REPO,
  EXIT_MANUAL,
};
