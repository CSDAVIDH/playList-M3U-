import 'server-only';

import type { RemoteResponse } from '../integrations/remote';
import { inspectLive } from './checkStream';
import { admissibleTarget } from './auditTarget';

type RequestEvent = {
  host: string; status: number; mime: string | null; dns: string; tls: string;
  range: string | null; hls: boolean;
};
export type AuditStreamResult = {
  checkedAt: string; durationMs: number; outcome: string; error: string | null;
  initialStatus: number | null; accessible: boolean; formatIdentified: boolean;
  manifestValid: boolean; segmentAccessible: boolean; requests: RequestEvent[];
};
type Getter = (target: string, signal: AbortSignal, limit: number) => Promise<RemoteResponse>;

export async function inspectAddress(url: string, get: Getter): Promise<AuditStreamResult> {
  const started = Date.now();
  const requests: RequestEvent[] = [];
  let outcome = 'pending', error: string | null = null, formatIdentified = false;
  let manifestValid = false, segmentAccessible = false;
  try {
    if (!admissibleTarget(url)) throw new Error('target_deferred');
    const inspection = await inspectLive(url, AbortSignal.timeout(15000), async (target, signal, limit) => {
      if (!admissibleTarget(target)) throw new Error('target_deferred');
      const response = await get(target, signal, limit);
      requests.push({
        host: new URL(target).hostname,
        status: response.status,
        mime: typeof response.headers?.['content-type'] === 'string'
          ? response.headers['content-type'].split(';')[0].trim().toLowerCase().slice(0, 120) : null,
        dns: 'resolved_public',
        tls: new URL(target).protocol === 'https:' ? 'validated' : 'not_applicable',
        range: typeof response.headers?.['content-range'] === 'string' ? response.headers['content-range'].slice(0, 120) : null,
        hls: response.body.toString('utf8', 0, 16).replace(/^\uFEFF/, '').startsWith('#EXTM3U'),
      });
      return response;
    });
    if (inspection.status === 'active') {
      outcome = 'technical_media';
      formatIdentified = true;
      manifestValid = inspection.detail.includes('Lista HLS');
      segmentAccessible = manifestValid;
    } else outcome = 'http_410_pending';
  } catch (reason) {
    const message = reason instanceof Error ? reason.message : '';
    const code = reason && typeof reason === 'object' && 'code' in reason ? reason.code : null;
    if (message === 'target_deferred') error = 'target_deferred';
    else if (message === 'host_deferred') error = 'host_deferred';
    else if (message === 'Demasiadas redirecciones') error = 'redirect_deferred';
    else if (/cifrado/i.test(message)) error = 'encrypted_deferred';
    else if (message === 'Dirección no pública' || message === 'URL no permitida') error = 'destination_blocked';
    else if (typeof code === 'string' && /^[A-Z0-9_]{1,30}$/.test(code)) error = code;
    else if (requests.at(-1)?.status && requests.at(-1)!.status >= 400) error = `http_${requests.at(-1)!.status}`;
    else error = 'unconfirmed';
    outcome = error === 'target_deferred' || error === 'host_deferred' || error === 'redirect_deferred' || error === 'encrypted_deferred'
      || error === 'destination_blocked' ? 'deferred' : 'technical_failure';
  }
  const initialStatus = requests[0]?.status ?? null;
  return {
    checkedAt: new Date().toISOString(), durationMs: Date.now() - started, outcome, error, initialStatus,
    accessible: initialStatus === 200 || initialStatus === 206, formatIdentified, manifestValid,
    segmentAccessible, requests,
  };
}
