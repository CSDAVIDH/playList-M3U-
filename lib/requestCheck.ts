import type { Availability } from './availability';

export class SessionExpiredError extends Error {}

export async function requestCheck(endpoint: string, id: string, force: boolean, signal: AbortSignal, sources?: string[]): Promise<Availability | null> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, force, ...(sources ? { sources } : {}) }),
      signal,
    });
    const result = await response.json();
    if (response.status === 429) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, 3000 + Math.random() * 1000);
        const abort = () => { clearTimeout(timer); reject(new DOMException('Cancelado', 'AbortError')); };
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, { once: true });
      });
      continue;
    }
    if (response.status === 404) return null;
    if (response.status === 401) throw new SessionExpiredError('La sesión VOD ha caducado. Inicia sesión de nuevo.');
    if (!response.ok) throw new Error(result.error || 'No se pudo comprobar el contenido.');
    return result as Availability;
  }
  throw new Error('El servicio de comprobación está ocupado. Vuelve a intentarlo.');
}
