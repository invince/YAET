/**
 * One CloudService call in its own process, so each YAET_HOME is resolved at
 * require time exactly like production (#303).
 *
 *   YAET_HOME, YAET_IT_GIT_ACTION=upload|download, YAET_IT_GIT_URL,
 *   YAET_IT_GIT_USER, YAET_IT_GIT_PASSWORD, YAET_IT_GIT_ITEMS (JSON array)
 *
 * Prints the CloudService response as JSON on stdout; the spec asserts on it.
 */
const { CloudService } = require('../../../back/src/runtime/services/cloudService');

const silentLog = { debug() {}, info() {}, warn() {}, error() {} };

async function main() {
  const service = new CloudService(silentLog);
  const cloud = {
    url: process.env.YAET_IT_GIT_URL,
    login: process.env.YAET_IT_GIT_USER,
    password: process.env.YAET_IT_GIT_PASSWORD,
    items: JSON.parse(process.env.YAET_IT_GIT_ITEMS || '[]'),
  };
  const response = process.env.YAET_IT_GIT_ACTION === 'download'
    ? await service.download(cloud)
    : await service.upload(cloud);
  process.stdout.write(JSON.stringify(response));
}

main().catch((err) => {
  process.stdout.write(JSON.stringify({ succeed: false, ok: [], ko: [err.message || String(err)] }));
  process.exitCode = 1;
});
