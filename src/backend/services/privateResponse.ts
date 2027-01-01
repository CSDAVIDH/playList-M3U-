import 'server-only';
import { requireAdmin } from '../auth/requireAdmin';

export function privateNoStore(handler: (request: Request) => Promise<Response>) {
  return async (request: Request): Promise<Response> => {
    const response = await handler(request);
    response.headers.set('Cache-Control', 'private, no-store');
    response.headers.append('Vary', 'Cookie');
    return response;
  };
}

export function adminResource(handler: (request: Request) => Promise<Response>) {
  return privateNoStore(async request => {
    const denied = await requireAdmin(request);
    return denied || handler(request);
  });
}
