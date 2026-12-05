/**
 * Config ops — thin wrapper over ConfigService so IPC/CLI share one path.
 */
async function load(configService, file, encrypted = false) {
  return configService.load(file, encrypted);
}

async function save(configService, file, data, encrypted = false) {
  return configService.save(file, data, encrypted);
}

module.exports = { load, save };
