import 'server-only';

import { randomUUID } from 'node:crypto';
import { NextResponse } from 'next/server';
import type { Availability } from '../../shared/availability';
import { acquireCheck, acquireItemCheck, redisCommand, releaseCheck, releaseItemCheck } from '../integrations/redis';
import { isTvSourceId, tvSources, TvSourceId } from '../../modules/tv/tvSources';
import { acquireLocal, allowLocal } from './localLimits';

const localCache = new Map<string, { result: Availability; expires: number }>();

type Options = {
  prefix: string;
  notFound: string;
  allowSources?: boolean;
  findUrl: (id: string, sources?: TvSourceId[]) => Promise<string | undefined>;
  check: (url: string, id: string) => Promise<Availability>;
};

export async function handleAvailability(request: Request, options: Options): Promise<NextResponse> {
  if (!allowLocal('availability', 120, 60_000)) {
    return NextResponse.json({ error: 'Demasiadas comprobaciones. Inténtalo más tarde.' }, { status: 429, headers: { 'Retry-After': '60' } });
  }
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
  let lease: string | undefined;
  let itemLease: string | undefined;
  const key = `${options.prefix}${body.id}`;
  if (!process.env.UPSTASH_REDIS_REST_URL || !process.env.UPSTASH_REDIS_REST_TOKEN) {
    const cached = localCache.get(key);
    if (!body.force && cached && cached.expires > Date.now()) return NextResponse.json(cached.result);
    const release = acquireLocal('availability', 3, key);
    if (!release) return NextResponse.json({ error: 'Comprobación ocupada; inténtalo de nuevo.' }, { status: 429, headers: { 'Retry-After': '3' } });
    try {
      const url = await options.findUrl(body.id, sources);
      if (!url) return NextResponse.json({ error: options.notFound }, { status: 404 });
      const result = await options.check(url, body.id);
      if (localCache.size >= 10000) {
        const oldest = localCache.keys().next().value;
        if (oldest) localCache.delete(oldest);
      }
      localCache.set(key, { result, expires: Date.now() + (result.status === 'active' ? 900_000 : result.status === 'inactive' ? 3_600_000 : 120_000) });
      return NextResponse.json(result);
    } catch {
      console.error('Error al comprobar disponibilidad en modo local.');
      return NextResponse.json({ error: 'No se pudo realizar la comprobación.' }, { status: 503 });
    } finally { release(); }
  }
  try {
    if (!body.force) {
      const cached = await redisCommand<string | null>('GET', key);
      if (cached) return NextResponse.json(JSON.parse(cached) as Availability);
    }
    const url = await options.findUrl(body.id, sources);
    if (!url) return NextResponse.json({ error: options.notFound }, { status: 404 });
    const itemToken = randomUUID();
    if (!await acquireItemCheck(key, itemToken)) {
      return NextResponse.json({ error: 'Esta comprobación ya está en curso; reintentando.' }, { status: 429, headers: { 'Retry-After': '3' } });
    }
    itemLease = itemToken;
    if (!body.force) {
      const cached = await redisCommand<string | null>('GET', key);
      if (cached) return NextResponse.json(JSON.parse(cached) as Availability);
    }
    lease = randomUUID();
    if (!await acquireCheck(lease)) {
      lease = undefined;
      return NextResponse.json({ error: 'Límite global alcanzado; reintentando.' }, { status: 429, headers: { 'Retry-After': '3' } });
    }
    const result = await options.check(url, body.id);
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
    if (itemLease) {
      try { await releaseItemCheck(key, itemLease); }
      catch { console.error('No se pudo liberar la comprobación del elemento.'); }
    }
  }
}
