'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { combineIndividuals, individualKey, initialIndividuals, readIndividuals } from '../../modules/catalog/individualCatalog';
import type { IndividualRecord } from '../../modules/catalog/individualCatalog';

export function useIndividualCatalog() {
  const [records, setRecords] = useState<IndividualRecord[]>([]);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const writable = useRef(false);
  useEffect(() => {
    const read = () => {
      try {
        setRecords(combineIndividuals(initialIndividuals(), readIndividuals(localStorage.getItem(individualKey))));
        writable.current = true;
        setError('');
      } catch {
        writable.current = false;
        setError('No se pudieron leer los contenidos guardados; no se modificarán los datos.');
      }
      setReady(true);
    };
    read();
    const sync = (event: StorageEvent) => { if (event.key === individualKey || event.key === null) read(); };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);
  const update = useCallback((operation: (current: IndividualRecord[]) => IndividualRecord[]) => {
    if (!writable.current) { setError('El almacenamiento local no está disponible.'); return false; }
    try {
      const current = combineIndividuals(initialIndividuals(), readIndividuals(localStorage.getItem(individualKey)));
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
