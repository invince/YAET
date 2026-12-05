/**
 * Known-hosts ops — list/add/remove/verify/import over KnownHostsService.
 */
function list(service) {
  return service.list();
}

function verify(service, host, port, keyType, base64) {
  return service.verify(host, port, keyType, base64);
}

function add(service, entry) {
  return service.add(entry);
}

function remove(service, entry) {
  return service.remove(entry);
}

function importOpenSSH(service, filePath) {
  return service.importOpenSSH(filePath);
}

module.exports = { list, verify, add, remove, importOpenSSH };
