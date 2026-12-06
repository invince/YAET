/**
 * Runtime ops — plain-JS business operations shared by tools, IPC and CLI.
 * No JSON Schema, no approval policy, no protocol envelope.
 */
module.exports = {
  exec: require('./exec'),
  connectors: require('./connectors'),
  files: require('./files'),
  sessions: require('./sessions'),
  profiles: require('./profiles'),
  config: require('./config'),
  security: require('./security'),
  cloud: require('./cloud'),
  knownHosts: require('./knownHosts'),
  tunnels: require('./tunnels'),
};
