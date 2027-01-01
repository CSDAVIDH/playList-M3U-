import 'server-only';

import { NextResponse } from 'next/server';
import { requireAdmin } from '../../auth/requireAdmin';
import { hasAdminSession } from '../../auth/adminAuth';
import { readAuditSummary } from '../../services/auditSummary';
import type { AuditSummary } from '../../../shared/types/auditSummary';

export async function auditSummaryResponse(
  request: Request,
  authenticate: (request: Request) => Promise<boolean>,
  load: () => Promise<AuditSummary>,
): Promise<NextResponse> {
  const denied = await requireAdmin(request, authenticate);
  if (denied) return denied;
  try {
    return NextResponse.json(await load(), { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    console.error('No se pudo leer el resumen privado de auditoría.');
    return NextResponse.json({ error: 'El resumen de auditoría no está disponible.' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } });
  }
}

export async function GET(request: Request): Promise<NextResponse> {
  return auditSummaryResponse(request, hasAdminSession, readAuditSummary);
}
