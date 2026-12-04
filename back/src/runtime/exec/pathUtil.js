function normalizeRemotePath(input) {
  const raw = String(input == null ? '' : input);
  if (!raw) return '/';
  const absolute = raw.startsWith('/');
  const out = [];
  for (const segment of raw.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (out.length > 0) {
        out.pop();
      } else if (!absolute) {
        out.push('..');
      }
      continue;
    }
    out.push(segment);
  }
  if (absolute) return out.length ? `/${out.join('/')}` : '/';
  return out.length ? out.join('/') : '.';
}

function isAbsoluteRemotePath(input) {
  return String(input == null ? '' : input).startsWith('/');
}

function remoteDir(input) {
  const normalized = normalizeRemotePath(input);
  if (!isAbsoluteRemotePath(normalized)) return normalized;
  if (normalized === '/') return '/';
  const trimmed = normalized.replace(/\/+$/, '');
  return trimmed || '/';
}

function remoteParentDir(input) {
  const normalized = normalizeRemotePath(input);
  if (normalized === '/') return '/';
  const absolute = isAbsoluteRemotePath(normalized);
  const segments = normalized.split('/').filter(Boolean);
  if (segments.length === 0) return absolute ? '/' : '.';
  segments.pop();
  if (absolute) return segments.length ? `/${segments.join('/')}` : '/';
  return segments.join('/') || '.';
}

function remoteBaseName(input) {
  const normalized = normalizeRemotePath(input);
  const segments = normalized.split('/').filter(Boolean);
  return segments[segments.length - 1] || '';
}

function joinRemote(dir, name) {
  const normalizedDir = remoteDir(dir);
  const base = String(name == null ? '' : name).replace(/^\/+/, '');
  if (!base) return normalizedDir;
  if (normalizedDir === '/') return `/${base}`;
  if (normalizedDir === '.') return base;
  return `${normalizedDir}/${base}`;
}

module.exports = {
  normalizeRemotePath,
  isAbsoluteRemotePath,
  remoteDir,
  remoteParentDir,
  remoteBaseName,
  joinRemote,
};
