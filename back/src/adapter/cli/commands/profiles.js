/**
 * `yaet profiles import-ssh-config|export-ssh-config` — OpenSSH migration
 * (roadmap A4). Human path: reads ~/.ssh/config (or --file), writes
 * profiles.json encrypted under the resolved master key. Audited by the
 * CLI entry wrapper like every other command.
 *
 *   profiles import-ssh-config [--file ~/.ssh/config] [--overwrite] [--dry-run]
 *   profiles export-ssh-config [--file <out>]   (default: stdout)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolveMasterKeyWithSource } = require('../../../runtime/credentials/masterKey');
const profilesOps = require('../../../runtime/ops/profiles');

async function getMasterKey() {
  const { key } = await resolveMasterKeyWithSource();
  return key;
}

function parseOpts(argv) {
  const opts = { file: null, overwrite: false, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--file') opts.file = argv[++i];
    else if (argv[i] === '--overwrite') opts.overwrite = true;
    else if (argv[i] === '--dry-run') opts.dryRun = true;
    else throw new Error(`Unknown option: ${argv[i]}`);
  }
  return opts;
}

async function runProfiles(argv) {
  const sub = argv[0];
  const opts = parseOpts(argv.slice(1));

  if (sub === 'import-ssh-config') {
    const file = opts.file
      ? path.resolve(opts.file.replace(/^~\//, os.homedir() + '/'))
      : path.join(os.homedir(), '.ssh', 'config');
    const text = fs.readFileSync(file, 'utf8');
    const report = await profilesOps.importSshConfig({
      text, getMasterKey, overwrite: opts.overwrite, dryRun: opts.dryRun,
    });
    const verb = opts.dryRun ? 'would import' : 'imported';
    console.log(`${report.imported.length} ${verb}: ${report.imported.join(', ') || '(none)'}`);
    if (report.overwritten.length) console.log(`overwritten: ${report.overwritten.join(', ')}`);
    if (report.skipped.length) console.log(`skipped (exists, use --overwrite): ${report.skipped.join(', ')}`);
    for (const u of report.unresolvedJumps) {
      console.log(`unresolved ProxyJump for ${u.alias}: ${u.proxyJump}`);
    }
    return 0;
  }

  if (sub === 'export-ssh-config') {
    const text = await profilesOps.exportSshConfig({ getMasterKey });
    if (opts.file) {
      fs.writeFileSync(path.join(opts.file), text, 'utf8');
      console.log(`Wrote ${opts.file}`);
    } else {
      process.stdout.write(text);
    }
    return 0;
  }

  throw new Error(`Unknown profiles subcommand: ${sub} (import-ssh-config|export-ssh-config)`);
}

module.exports = { runProfiles };
