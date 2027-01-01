'use client';

import { useEffect, useState } from 'react';
import type { StagingEntry, StagingPage } from '../../../shared/types/stagingInventory';

const key = (entry: StagingEntry) => JSON.stringify([entry.sourceId, entry.snapshot, entry.ordinal]);

export default function StagingReview() {
  const [source, setSource] = useState('');
  const [type, setType] = useState('');
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState('');
  const [country, setCountry] = useState('');
  const [category, setCategory] = useState('');
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<StagingPage | null>(null);
  const [selected, setSelected] = useState<Record<string, StagingEntry>>({});
  const [results, setResults] = useState<Record<string, string>>({});
  const [alternatives, setAlternatives] = useState<Record<string, string[]>>({});
  const [checking, setChecking] = useState(false);
  const [refreshResult, setRefreshResult] = useState('');
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ source, type, status, search, country, category, offset: String(offset) });
    setError('');
    void fetch(`/api/admin/staging?${params}`, { cache: 'no-store', signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error('No se pudo consultar el inventario privado.');
        return await response.json() as StagingPage;
      })
      .then(setPage)
      .catch(reason => {
        if (!controller.signal.aborted) {
          setPage(null);
          setError(reason instanceof Error ? reason.message : 'No se pudo consultar el inventario.');
        }
      });
    return () => controller.abort();
  }, [source, type, status, search, country, category, offset, reload]);

  const check = async (entries: StagingEntry[]) => {
    if (!entries.length) { setError('Selecciona al menos un registro.'); return; }
    setChecking(true);
    setError('');
    try {
      for (const [index, entry] of entries.entries()) {
        if (index) await new Promise(resolve => setTimeout(resolve, 1200));
        const response = await fetch('/api/admin/staging', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sourceId: entry.sourceId, ordinal: entry.ordinal, snapshot: entry.snapshot }),
        });
        const result: { error?: string; outcome?: string; checkedAt?: string } = await response.json();
        if (!response.ok) throw new Error(result.error || 'No se pudo guardar la comprobación.');
        const label = result.outcome === 'technical_media' ? 'Contenido multimedia detectado; reproducción no confirmada' :
          result.outcome === 'technical_failure' ? 'Fallo técnico; actividad sin confirmar' : 'Resultado inconcluso';
        setResults(previous => ({ ...previous, [key(entry)]: `${label} (${result.checkedAt})` }));
      }
      setReload(value => value + 1);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'No se pudo completar la comprobación.');
    } finally { setChecking(false); }
  };

  const loadAlternatives = async (entry: StagingEntry) => {
    setError('');
    try {
      const params = new URLSearchParams({ details: '1', source: entry.sourceId, ordinal: String(entry.ordinal) });
      if (entry.snapshot) params.set('snapshot', entry.snapshot);
      const response = await fetch(`/api/admin/staging?${params}`, { cache: 'no-store' });
      if (!response.ok) throw new Error('No se pudieron consultar las alternativas.');
      const body: { alternatives: string[] } = await response.json();
      setAlternatives(previous => ({ ...previous, [key(entry)]: body.alternatives }));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'No se pudieron consultar las alternativas.');
    }
  };

  const refreshSource = async () => {
    setChecking(true);
    setError('');
    setRefreshResult('');
    try {
      const response = await fetch('/api/admin/staging', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'refresh', sourceId: source }),
      });
      const body: { error?: string; outcome?: string; entries?: number | null } = await response.json();
      if (!response.ok) throw new Error(body.error || 'No se pudo actualizar la fuente.');
      setRefreshResult(`Consulta guardada: ${body.outcome}; apariciones: ${body.entries ?? 'no disponibles'}. La revisión histórica no se reemplaza.`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'No se pudo actualizar la fuente.');
    } finally { setChecking(false); }
  };

  const change = (setter: (value: string) => void, value: string) => { setOffset(0); setter(value); };
  return <section className="verification-panel" aria-labelledby="staging-title">
    <h2 id="staging-title">Inventario privado de fuentes</h2>
    <p>Son apariciones históricas, no estaciones únicas. La comprobación técnica no confirma reproducción ni autoriza su publicación.</p>
    <div className="catalog-filters">
      <label>Fuente <select value={source} onChange={event => change(setSource, event.target.value)}>
        <option value="">Todas</option>
        {page?.sources.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>
      <label>Clasificación <select value={type} onChange={event => change(setType, event.target.value)}>
        <option value="">Todas</option><option value="tv">TV</option><option value="radio">Radio</option>
        <option value="undetermined">Sin determinar</option>
      </select></label>
      <label>Actividad <select value={status} onChange={event => change(setStatus, event.target.value)}>
        <option value="">Todas</option><option value="active">active</option><option value="inactive">inactive</option>
        <option value="pending">pending</option>
      </select></label>
      <label>Nombre <input value={search} maxLength={200} onChange={event => change(setSearch, event.target.value)} /></label>
      <label>País exacto <input value={country} maxLength={100} onChange={event => change(setCountry, event.target.value)} /></label>
      <label>Categoría exacta <input value={category} maxLength={200} onChange={event => change(setCategory, event.target.value)} /></label>
    </div>
    <button type="button" disabled={!source || checking} onClick={() => void refreshSource()}>Actualizar fuente seleccionada</button>
    {refreshResult && <p role="status">{refreshResult}</p>}
    {error && <p className="catalog-error" role="alert">{error}</p>}
    {page && <>
      <p>{page.total} apariciones · {Object.keys(selected).length} seleccionadas</p>
      <button type="button" disabled={checking || !Object.keys(selected).length} onClick={() => void check(Object.values(selected))}>
        {checking ? 'Comprobando...' : 'Comprobar seleccionadas'}
      </button>
      <ul>
        {page.entries.map(entry => <li key={key(entry)}>
          <label><input type="checkbox" checked={!!selected[key(entry)]} disabled={checking || entry.type === 'undetermined'}
            onChange={event => setSelected(previous => {
              const next = { ...previous };
              if (event.target.checked) next[key(entry)] = entry; else delete next[key(entry)];
              return next;
            })} /> {entry.name}</label>{' '}
          · {entry.type} · {entry.status} · confianza {entry.confidence}
          {' '}· fuente: {entry.sourceId}
          {entry.identifier ? ` · identificador: ${entry.identifier}` : ''}
          {entry.language ? ` · idioma: ${entry.language}` : ''}
          {entry.country ? ` · ${entry.country}` : ''}{entry.category ? ` · ${entry.category}` : ''}
          {' '}<button type="button" disabled={checking || entry.type === 'undetermined'}
            onClick={() => void check([entry])}>Recargar</button>
          {' '}<button type="button" onClick={() => void loadAlternatives(entry)}>Consultar alternativas</button>
          {results[key(entry)] && <span role="status"> · {results[key(entry)]}</span>}
          {entry.lastCheck && <p>Última comprobación: {entry.lastCheck.checkedAt} · {entry.lastCheck.outcome}
            {' '}· HTTP {entry.lastCheck.httpStatus ?? 'sin respuesta'}
            {' '}· formato {entry.lastCheck.formatIdentified ? 'identificado' : 'no confirmado'}
            {' '}· manifiesto {entry.lastCheck.manifestValid ? 'válido' : 'no confirmado'}
            {' '}· segmento {entry.lastCheck.segmentAccessible ? 'accesible' : 'no confirmado'}. Reproducción sin confirmar.</p>}
          {alternatives[key(entry)] && <div>
            <p>Posibles alternativas por identificador compartido; no se han fusionado ni confirmado registros.</p>
            {alternatives[key(entry)].length
              ? <ul>{alternatives[key(entry)].map(url => <li key={url}>{url}</li>)}</ul>
              : <p>No hay alternativas disponibles para mostrar.</p>}
          </div>}
        </li>)}
      </ul>
      <div className="verification-actions">
        <button type="button" disabled={offset === 0} onClick={() => setOffset(value => Math.max(0, value - 100))}>Anterior</button>
        <button type="button" disabled={offset + 100 >= page.total} onClick={() => setOffset(value => value + 100)}>Siguiente</button>
      </div>
    </>}
  </section>;
}
