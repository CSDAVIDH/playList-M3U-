import 'server-only';

export function allowedSourceRequest(request: Request): boolean {
  if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') return false;
  const origin = request.headers.get('origin');
  if (!origin) return true;
  try {
    const url = new URL(origin);
    const host = request.headers.get('host');
    return !!host && ['http:', 'https:'].includes(url.protocol) && url.host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}
