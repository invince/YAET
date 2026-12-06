/**
 * Tunnel ops — UI-facing wrappers around TunnelService. Not exposed to tools.
 */
function list(service) {
  return service.list();
}

function snapshot(service, entry) {
  return service.snapshot(entry);
}

module.exports = { list, snapshot };
