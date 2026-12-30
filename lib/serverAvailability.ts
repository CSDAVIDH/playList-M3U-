import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import type { Availability } from './availability';
import { acquireCheck, redisCommand, releaseCheck } from './redis';
import { isTvSourceId, tvSources, TvSourceId } from './tvSources';

type Options = {
  prefix: string;
  notFound: string;
  allowSources?: boolean;
  findUrl: (id: string, sources?: TvSourceId[]) => Promise<string | undefined>;
  check: (url: string) => Promise<Availability>;
};

export async function handleAvailability(request: Request, options: Options): Promise<NextResponse> {
  const length = Number(request.headers.get('content-length') || 0);
  if (length > 1024) return NextResponse.json({ error: 'Solicitud demasiado grande.' }, { status: 413 });
  let body: { id?: unknown; force?: unknown; sources?: unknown };
  try {
    if (!request.body) throw new Error('Falta el cuerpo');
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 1024) {
        await reader.cancel();
        return NextResponse.json({ error: 'Solicitud demasiado grande.' }, { status: 413 });
      }
      chunks.push(value);
    }
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return NextResponse.json({ error: 'Solicitud inválida.' }, { status: 400 });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.id !== 'string' || !/^[a-f0-9]{64}$/.test(body.id) ||
      (body.force !== undefined && typeof body.force !== 'boolean')) {
    return NextResponse.json({ error: 'Identificador o fuentes inválidos.' }, { status: 400 });
  }
  let sources: TvSourceId[] | undefined;
  if (body.sources !== undefined) {
    if (!options.allowSources || !Array.isArray(body.sources) || body.sources.length > tvSources.length) {
      return NextResponse.json({ error: 'Fuentes inválidas.' }, { status: 400 });
    }
    const valid = body.sources.filter((value: unknown): value is TvSourceId => typeof value === 'string' && isTvSourceId(value));
    if (valid.length !== body.sources.length) return NextResponse.json({ error: 'Fuentes inválidas.' }, { status: 400 });
    sources = valid;
  }
  if (!process.env.UPSTASH_REDIS_REST_URL || !process.env.UPSTASH_REDIS_REST_TOKEN) {
    return NextResponse.json({ error: 'Configura Upstash Redis en el servidor para comprobar y guardar disponibilidad.' }, { status: 503 });
  }
  let lease: string | undefined;
  try {
    const key = `${options.prefix}${body.id}`;
    if (!body.force) {
      const cached = await redisCommand<string | null>('GET', key);
      if (cached) return NextResponse.json(JSON.parse(cached) as Availability);
    }
    const url = await options.findUrl(body.id, sources);
    if (!url) return NextResponse.json({ error: options.notFound }, { status: 404 });
    lease = randomUUID();
    if (!await acquireCheck(lease)) {
      lease = undefined;
      return NextResponse.json({ error: 'Límite global alcanzado; reintentando.' }, { status: 429, headers: { 'Retry-After': '3' } });
    }
    const result = await options.check(url);
    await redisCommand('SET', key, JSON.stringify(result), 'EX', result.status === 'active' ? 900 : result.status === 'inactive' ? 3600 : 120);
    return NextResponse.json(result);
  } catch {
    console.error('Error al comprobar disponibilidad.');
    return NextResponse.json({ error: 'No se pudo realizar la comprobación. Revisa la configuración del servicio.' }, { status: 503 });
  } finally {
    if (lease) {
      try { await releaseCheck(lease); }
      catch { console.error('No se pudo liberar el turno de comprobación.'); }
    }
  }
}
