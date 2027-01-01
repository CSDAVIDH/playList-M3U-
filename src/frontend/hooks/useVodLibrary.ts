'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { emptyLibrary, readLibrary, toggleFavorite } from '../../shared/vodLibrary';
import type { VodLibrary } from '../../shared/vodLibrary';

const legacyKey = 'm3ua:vod-library:v1';
const storageKey = 'm3ua:vod-favorites:v1';

export function useVodLibrary() {
  const [library, setLibrary] = useState<VodLibrary>(emptyLibrary);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const current = useRef(library);
  const writable = useRef(false);

  useEffect(() => {
    const read = () => {
      try {
        const saved = window.localStorage.getItem(storageKey);
        const next = { ...readLibrary(saved === null ? window.localStorage.getItem(legacyKey) : saved), history: {} };
        current.current = next;
        setLibrary(next);
        writable.current = true;
        setError('');
      } catch {
        writable.current = false;
        setError('No se pueden leer los favoritos y el historial guardados en este navegador.');
      }
      setReady(true);
    };
    read();
    const sync = (event: StorageEvent) => { if (event.key === storageKey || event.key === legacyKey || event.key === null) read(); };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);

  const save = useCallback((next: VodLibrary) => {
    if (!writable.current) {
      setError('No se pueden guardar favoritos ni historial en este navegador.');
      return;
    }
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(next));
      current.current = next;
      setLibrary(next);
      setError('');
    } catch {
      setError('No se pudieron guardar los cambios. Revisa el almacenamiento del navegador.');
    }
  }, []);

  const toggle = useCallback((key: string) => save(toggleFavorite(current.current, key)), [save]);
  return { library, ready, error, toggle };
}
