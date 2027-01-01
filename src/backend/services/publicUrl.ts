import 'server-only';

export function isPublicUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return false;
    const path = decodeURIComponent(url.pathname);
    return !/(?:^|\/)(?:token|auth|authorization|signature|secret|password|api[-_]?key)(?:[\/=_.-]|$)/i.test(path);
  } catch {
    return false;
  }
}
