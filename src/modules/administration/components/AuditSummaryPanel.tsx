'use client';

import { useCallback, useEffect, useState } from 'react';
import type { AuditSummary } from '../../../shared/types/auditSummary';
import StagingReview from './StagingReview';

export default function AuditSummaryPanel() {
  const [summary, setSummary] = useState<AuditSummary | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const response = await fetch('/api/admin/audit-summary', { cache: 'no-store' });
      if (!response.ok) throw new Error('El resumen privado no está disponible.');
      setSummary(await response.json() as AuditSummary);
    } catch (reason) {
      setSummary(null);
      setError(reason instanceof Error ? reason.message : 'No se pudo consultar el resumen.');
    } finally { setLoading(false); }
  }, []);

  useEffect(() => { void load(); }, [load]);

  return (
    <>
    <section className="verification-panel" aria-labelledby="audit-summary-title">
      <h2 id="audit-summary-title">Auditoría privada de fuentes</h2>
      {loading && <p role="status">Cargando resumen...</p>}
      {error && <p className="catalog-error" role="alert">{error}</p>}
      {summary && <>
        <p>Entradas: {summary.totalEntries} · Antes pendientes: {summary.priorPending}</p>
        <p>TV: {summary.mediaType.tv} · Radio: {summary.mediaType.radio} · Sin determinar: {summary.mediaType.undetermined}</p>
        <p>Confianza alta: {summary.confidence.high} · Media: {summary.confidence.medium} · Baja: {summary.confidence.low}</p>
        <p>Coincidencias por URL: {summary.catalogUrlEntries} · Por identificador: {summary.catalogIdentifierEntries} · Conflictos: {summary.identifierConflicts}</p>
        <p>Actividad pendiente: {summary.pendingActivity}. No se han activado estaciones.</p>
      </>}
      <button type="button" onClick={() => void load()} disabled={loading}>Actualizar resumen</button>
    </section>
    <StagingReview />
    </>
  );
}
