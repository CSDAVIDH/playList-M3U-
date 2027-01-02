'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { CatalogChannel } from '../../shared/types/tvCatalog';
import type { FinalList, FinalStation } from '../../shared/types/publicStation';
import { finalChannel } from '../../modules/catalog/finalStation';
import { combineStoredTvAvailability, confirmTvPlayback, readTvAvailability, tvAvailabilityKey } from '../../modules/tv/tvAvailability';
import type { TvAvailability } from '../../modules/tv/tvAvailability';

export function useCatalog() {
  const [channels, setChannels] = useState<CatalogChannel[]>([]);
  const [tv247Channels, setTv247Channels] = useState<CatalogChannel[]>([]);
  const [radioChannels, setRadioChannels] = useState<CatalogChannel[]>([]);
  const [availability, setAvailability] = useState<TvAvailability>({});
  const availabilityRef = useRef(availability);
  availabilityRef.current = availability;
  const [availabilityReady, setAvailabilityReady] = useState(false);
  const [availabilityError, setAvailabilityError] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      setLoading(true);
      setError('');
      try {
        const response = await fetch('/api/catalog', { signal: controller.signal, cache: 'no-store' });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'No se pudo cargar el catálogo.');
        if (!Array.isArray(result)) throw new Error('El catálogo recibido no es válido.');
        const stations = result as FinalStation[];
        const list = (name: FinalList) => stations.filter(station => station.list === name).map(finalChannel);
        setChannels(list('tv'));
        setTv247Channels(list('tv247'));
        setRadioChannels(list('radio'));
      } catch (reason) {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : 'Error al cargar las listas.');
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    };
    void load();
    return () => controller.abort();
  }, []);

  const playbackStarted = useCallback((id: string) => {
    const playedAt = new Date().toISOString();
    setAvailability(previous => ({ ...previous, [id]: confirmTvPlayback(previous[id], playedAt) }));
  }, []);

  useEffect(() => {
    try {
      const stored = readTvAvailability(localStorage.getItem(tvAvailabilityKey));
      setAvailability(previous => combineStoredTvAvailability(stored, previous));
      setAvailabilityReady(true);
    } catch (reason) {
      setAvailabilityError(reason instanceof Error ? reason.message : 'No se pudieron recuperar los estados de TV.');
    }
  }, []);

  useEffect(() => {
    if (!availabilityReady) return;
    const save = () => {
      try {
        const stored = readTvAvailability(localStorage.getItem(tvAvailabilityKey));
        localStorage.setItem(tvAvailabilityKey, JSON.stringify({ version: 2, entries: combineStoredTvAvailability(stored, availabilityRef.current) }));
        setAvailabilityError('');
      } catch {
        setAvailabilityError('No se pudieron guardar los estados de TV en este navegador; se mantienen solo en memoria.');
      }
    };
    const timer = setTimeout(save, 1000);
    window.addEventListener('pagehide', save);
    return () => { clearTimeout(timer); window.removeEventListener('pagehide', save); };
  }, [availability, availabilityReady]);

  return { channels, tv247Channels, radioChannels, availability, error, loading, availabilityError, playbackStarted };
}
