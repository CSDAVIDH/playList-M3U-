'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { combineIndividuals, individualKey, readIndividuals } from '../../modules/catalog/individualCatalog';
import type { IndividualRecord } from '../../modules/catalog/individualCatalog';

export function useIndividualCatalog(publicSeeds: IndividualRecord[]) {
  const [records, setRecords] = useState<IndividualRecord[]>([]);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const writable = useRef(false);
  const privateReady = useRef(false);
  const seeds = useRef(publicSeeds);
  useEffect(() => {
    let active = true;
    let controller: AbortController | undefined;
    const read = () => {
      try {
        const saved = privateReady.current ? readIndividuals(localStorage.getItem(individualKey)) : [];
        setRecords(combineIndividuals(seeds.current, saved));
        writable.current = false;
        setError('');
      } catch {
        writable.current = false;
        setError('No se pudieron leer los contenidos guardados; no se modificarán los datos.');
      }
      setReady(true);
    };
    const refreshAdminSeeds = (event: Event) => {
      controller?.abort();
      privateReady.current = false;
      seeds.current = publicSeeds;
      read();
      if (!(event instanceof CustomEvent) || event.detail !== true) return;
      controller = new AbortController();
      const current = controller;
      void fetch('/api/admin/individual-seeds', { cache: 'no-store', signal: current.signal }).then(async response => {
        if (response.status === 401) return;
        if (!response.ok) throw new Error('No se pudieron cargar los registros administrativos.');
        const body: unknown = await response.json();
        if (!body || typeof body !== 'object' || !('records' in body)) throw new Error('Respuesta administrativa inválida.');
        const records = readIndividuals(JSON.stringify(body.records));
        if (active && !current.signal.aborted) {
          seeds.current = records;
          privateReady.current = true;
          read();
        }
      }).catch(reason => {
        if (active && !current.signal.aborted) setError(reason instanceof Error ? reason.message : 'No se pudieron cargar los registros administrativos.');
      });
    };
    read();
    const sync = (event: StorageEvent) => { if (event.key === individualKey || event.key === null) read(); };
    window.addEventListener('storage', sync);
    window.addEventListener('m3ua:admin-session-changed', refreshAdminSeeds);
    return () => {
      active = false;
      privateReady.current = false;
      writable.current = false;
      controller?.abort();
      window.removeEventListener('storage', sync);
      window.removeEventListener('m3ua:admin-session-changed', refreshAdminSeeds);
    };
  }, [publicSeeds]);
  const update = useCallback((operation: (current: IndividualRecord[]) => IndividualRecord[]) => {
    if (!writable.current) { setError('El guardado local administrativo está deshabilitado para proteger la privacidad.'); return false; }
    try {
      const current = combineIndividuals(seeds.current, readIndividuals(localStorage.getItem(individualKey)));
      const next = readIndividuals(JSON.stringify(operation(current)));
      localStorage.setItem(individualKey, JSON.stringify(next));
      setRecords(next);
      setError('');
      return true;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'No se pudieron guardar los contenidos.');
      return false;
    }
  }, []);
  return { records, ready, error, update };
}
