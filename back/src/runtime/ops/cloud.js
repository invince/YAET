/**
 * Cloud ops — upload/download wrappers around CloudService.
 */
async function upload(cloudService, ...args) {
  return cloudService.upload(...args);
}

async function download(cloudService, ...args) {
  return cloudService.download(...args);
}

module.exports = { upload, download };
