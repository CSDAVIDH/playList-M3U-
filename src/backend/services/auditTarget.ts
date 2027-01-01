import 'server-only';

export function admissibleTarget(value: string): boolean {
  try {
    const url = new URL(value);
    const path = decodeURIComponent(url.pathname);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search &&
      (!url.port || url.port === '80' || url.port === '443') &&
      !/\/(?:live|movie|series)\/[^/]+\/[^/]+\/[^/]+(?:\/|$)/i.test(path) &&
      !/(?:^|\/)(?:token|auth|password|secret|api[_-]?key)(?:\/|=)/i.test(path);
  } catch { return false; }
}
