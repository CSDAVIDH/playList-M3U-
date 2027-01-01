'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { emptyJsonCatalog, jsonCatalogKey, readJsonCatalog } from '../../modules/catalog/jsonCatalog';
import type { JsonCatalog } from '../../modules/catalog/jsonCatalog';

export function useJsonCatalog() {
  const [catalog, setCatalog] = useState<JsonCatalog>(emptyJsonCatalog);
  const [error, setError] = useState('');
  const [ready, setReady] = useState(false);
  const [writable, setWritable] = useState(false);
  const canWrite = useRef(false);

  useEffect(() => {
    const read = () => {
      try {
        setCatalog(readJsonCatalog(localStorage.getItem(jsonCatalogKey)));
        canWrite.current = false;
        setWritable(false);
        setError('');
      } catch {
        canWrite.current = false;
        setWritable(false);
        setError('No se pudo leer el catálogo JSON local. No se modificarán los datos guardados.');
      }
      setReady(true);
    };
    read();
    const sync = (event: StorageEvent) => { if (event.key === jsonCatalogKey || event.key === null) read(); };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);

  const update = useCallback((operation: (current: JsonCatalog) => JsonCatalog) => {
    if (!canWrite.current) { setError('El guardado local administrativo está deshabilitado para proteger la privacidad.'); return; }
    try {
      const current = readJsonCatalog(localStorage.getItem(jsonCatalogKey));
      const next = operation(current);
      if (next !== current) localStorage.setItem(jsonCatalogKey, JSON.stringify(next));
      setCatalog(next);
      setError('');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'No se pudo guardar el catálogo local.');
    }
  }, []);

  return { catalog, error, setError, ready, writable, update };
}
