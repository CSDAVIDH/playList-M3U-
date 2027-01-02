import 'server-only';

import { NextResponse } from 'next/server';
import { readFinalCatalog } from '../services/finalCatalog';

export async function GET() {
  try {
    return NextResponse.json(readFinalCatalog().stations, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    console.error('Error al cargar el catálogo.');
    return NextResponse.json({ error: 'No se pudo cargar el catálogo. Vuelve a intentarlo.' }, { status: 503 });
  }
}
