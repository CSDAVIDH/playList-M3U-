import 'server-only';

import { NextResponse } from 'next/server';
import { sameAdminOrigin } from '../../auth/adminAuth';
import { requireAdmin } from '../../auth/requireAdmin';
import { acquireLocal, allowLocal } from '../../services/localLimits';
import { checkStagingEntry, readStaging, readStagingAlternatives, refreshStagingSource } from '../../services/stagingInventory';

export async function GET(request: Request): Promise<Response> {
  const denied = await requireAdmin(request);
  if (denied) return denied;
  try {
    const params = new URL(request.url).searchParams;
    if (params.get('details') === '1') {
      const ordinal = params.get('ordinal') || '';
      if (!/^\d{1,9}$/.test(ordinal)) throw new Error('Registro inválido.');
      return NextResponse.json({ alternatives: readStagingAlternatives(params.get('source') || '', Number(ordinal), params.get('snapshot')) });
    }
    return NextResponse.json(readStaging(params));
  } catch {
    console.error('No se pudo consultar el inventario privado.');
    return NextResponse.json({ error: 'El inventario privado no está disponible o los filtros no son válidos.' }, { status: 503 });
  }
}

export async function POST(request: Request): Promise<Response> {
  const denied = await requireAdmin(request);
  if (denied) return denied;
  if (!sameAdminOrigin(request)) return NextResponse.json({ error: 'Origen no permitido.' }, { status: 403 });
  let value: unknown;
  try {
    const body = await request.text();
    if (body.length > 1024) throw new Error('Solicitud demasiado grande.');
    value = JSON.parse(body);
  } catch {
    return NextResponse.json({ error: 'Solicitud inválida.' }, { status: 400 });
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return NextResponse.json({ error: 'Solicitud inválida.' }, { status: 400 });
  }
  const data = value as Record<string, unknown>;
  if (typeof data.sourceId !== 'string' ||
      (data.action !== 'refresh' && (!Number.isSafeInteger(data.ordinal) ||
        (data.snapshot !== undefined && data.snapshot !== null && typeof data.snapshot !== 'string')))) {
    return NextResponse.json({ error: 'Solicitud inválida.' }, { status: 400 });
  }
  if (data.action !== 'refresh') {
    try {
      return NextResponse.json(await checkStagingEntry(data.sourceId, data.ordinal as number,
        typeof data.snapshot === 'string' ? data.snapshot : null));
    } catch {
      console.error('No se pudo completar o guardar la comprobación privada.');
      return NextResponse.json({ error: 'No se pudo completar o guardar la comprobación.' }, { status: 503 });
    }
  }
  const release = acquireLocal('staging-network', 1);
  if (!release) return NextResponse.json({ error: 'Ya hay una comprobación en curso.' }, { status: 429 });
  try {
    if (!allowLocal('staging-network', 1, 1000)) {
      return NextResponse.json({ error: 'Espera antes de realizar otra comprobación.' }, { status: 429 });
    }
    return NextResponse.json(await refreshStagingSource(data.sourceId));
  } catch {
    console.error('No se pudo completar o guardar la comprobación privada.');
    return NextResponse.json({ error: 'No se pudo completar o guardar la comprobación.' }, { status: 503 });
  } finally { release(); }
}
