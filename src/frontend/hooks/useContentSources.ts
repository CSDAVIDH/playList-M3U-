'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { contentSourcesKey, readContentSources, updateContentSource } from '../../modules/catalog/contentSources';
import type { ContentSource } from '../../modules/catalog/contentSources';

export function useContentSources() {
  const [sources, setSources] = useState<ContentSource[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const writable = useRef(false);

  useEffect(() => {
    const read = () => {
      try { setSources(readContentSources(localStorage.getItem(contentSourcesKey))); writable.current = false; setError(''); }
      catch { writable.current = false; setError('No se pudieron leer las fuentes guardadas. No se modificarán los datos.'); }
      setReady(true);
    };
    read();
    const sync = (event: StorageEvent) => { if (event.key === contentSourcesKey || event.key === null) read(); };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);

  const update = useCallback((operation: (sources: ContentSource[]) => ContentSource[]) => {
    if (!writable.current) { setError('El guardado local administrativo está deshabilitado para proteger la privacidad.'); return false; }
    try {
      const current = readContentSources(localStorage.getItem(contentSourcesKey));
      const next = readContentSources(JSON.stringify(operation(current)));
      localStorage.setItem(contentSourcesKey, JSON.stringify(next));
      setSources(next);
      setError('');
      return true;
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'No se pudieron guardar las fuentes.'); return false; }
  }, []);

  const refresh = useCallback(async (source: ContentSource, file?: File) => {
    if (busy) return;
    setBusy(source.id);
    try {
      let raw: string;
      if (file) {
        if (file.size > 1024 * 1024) throw new Error('El archivo supera 1 MiB.');
        raw = await file.text();
      } else {
        if (!source.url) throw new Error('Selecciona de nuevo el archivo de esta fuente.');
        const response = await fetch('/api/sources/import', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: source.url }),
        });
        const body: { text?: string; error?: string } = await response.json();
        if (!response.ok || typeof body.text !== 'string') throw new Error(body.error || 'No se pudo actualizar la fuente.');
        raw = body.text;
      }
      updateContentSource(source, raw, new Date().toISOString());
      update(current => current.map(item => {
        if (item.id !== source.id) return item;
        if (item.url !== source.url || item.destination !== source.destination) throw new Error('La fuente cambió durante la actualización. Vuelve a intentarlo.');
        return updateContentSource(item, raw, new Date().toISOString());
      }));
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : 'No se pudo actualizar la fuente.';
      update(current => current.map(item => item.id === source.id ? { ...item, error: message } : item));
    } finally { setBusy(null); }
  }, [busy, update]);

  return { sources, error, ready, busy, update, refresh };
}

export async function prepareContentPlayback(url: string): Promise<string> {
  const response = await fetch('/api/sources/playback', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }),
  });
  const body: { url?: string; error?: string } = await response.json();
  if (!response.ok || !body.url) throw new Error(body.error || 'No se pudo preparar la reproducción.');
  return body.url;
}
