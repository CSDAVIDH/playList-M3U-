'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { CatalogChannel } from './catalog';
import type { Availability } from './availability';
import { requestCheck } from './requestCheck';
import { tvSources, TvSourceId } from './tvSources';
import { useVerificationQueue } from './useVerificationQueue';

type CatalogResponse = { channels: CatalogChannel[]; total: number; version: string; warnings: string[] };

export function useCatalog() {
  const [sourceIds, setSourceIds] = useState<TvSourceId[]>(() => tvSources.map(source => source.id));
  const sourceIdsRef = useRef(sourceIds);
  sourceIdsRef.current = sourceIds;
  const [channels, setChannels] = useState<CatalogChannel[]>([]);
  const [availability, setAvailability] = useState<Record<string, Availability>>({});
  const [warnings, setWarnings] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [manualId, setManualId] = useState<string | null>(null);
  const loadController = useRef<AbortController | null>(null);
  const manualController = useRef<AbortController | null>(null);
  const queue = useVerificationQueue<CatalogChannel>(
    (channel, force, signal) => requestCheck('/api/check', channel.id, force, signal, sourceIdsRef.current),
    (batch, results) => {
      if (results.some(result => result === null)) setWarnings(previous => Array.from(new Set([...previous, 'Algunos canales ya no están en las listas actuales. Actualiza el catálogo.'])));
      setAvailability(previous => {
        const next = { ...previous };
        batch.forEach((channel, index) => {
          const result = results[index];
          if (result && (!next[channel.id] || next[channel.id].checkedAt <= result.checkedAt)) next[channel.id] = result;
        });
        return next;
      });
    },
    reason => setError(reason instanceof Error ? reason.message : 'Error al comprobar los canales.'),
  );
  const { stop } = queue;

  const load = useCallback(async (refresh = false) => {
    stop();
    manualController.current?.abort();
    setManualId(null);
    loadController.current?.abort();
    const controller = new AbortController();
    loadController.current = controller;
    setLoading(true);
    setError('');
    try {
      const readPage = async (params: URLSearchParams): Promise<CatalogResponse> => {
        const response = await fetch(`/api/catalog?${params}`, { signal: controller.signal, cache: 'no-store' });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'No se pudo cargar el catálogo.');
        return result as CatalogResponse;
      };
      const firstParams = new URLSearchParams({ sources: sourceIds.join(',') });
      if (refresh) firstParams.set('refresh', '1');
      const first = await readPage(firstParams);
      const all = [...first.channels];
      const sourceWarnings = new Set(first.warnings);
      while (all.length < first.total) {
        const page = await readPage(new URLSearchParams({ offset: String(all.length), version: first.version, sources: sourceIds.join(',') }));
        if (!page.channels.length) throw new Error('El catálogo quedó incompleto. Vuelve a actualizar las listas.');
        all.push(...page.channels);
        page.warnings.forEach(warning => sourceWarnings.add(warning));
      }
      setChannels(all);
      setWarnings([...sourceWarnings]);
      setAvailability({});
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : 'Error al cargar las listas.');
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [sourceIds, stop]);

  const checkAll = useCallback((list: CatalogChannel[], force = false) => {
    manualController.current?.abort();
    setManualId(null);
    setError('');
    queue.start(list, force);
  }, [queue.start]);

  const checkOne = useCallback(async (channel: CatalogChannel) => {
    if (manualId) return;
    const controller = new AbortController();
    manualController.current = controller;
    setManualId(channel.id);
    setError('');
    try {
      const result = await requestCheck('/api/check', channel.id, true, controller.signal, sourceIdsRef.current);
      if (!controller.signal.aborted) {
        if (!result) setWarnings(previous => Array.from(new Set([...previous, 'Algunos canales ya no están en las listas actuales. Actualiza el catálogo.'])));
        else setAvailability(previous =>
          previous[channel.id] && previous[channel.id].checkedAt > result.checkedAt ? previous : { ...previous, [channel.id]: result }
        );
      }
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : 'Error al comprobar el canal.');
    } finally {
      if (manualController.current === controller) setManualId(null);
    }
  }, [manualId]);

  useEffect(() => {
    void load();
    return () => {
      loadController.current?.abort();
      stop();
      manualController.current?.abort();
    };
  }, [load, stop]);

  useEffect(() => {
    if (channels.length) {
      const added = channels.filter(channel => channel.sourceIds.includes('manual'));
      void checkAll([...added, ...channels.filter(channel => !channel.sourceIds.includes('manual'))]);
    }
    return () => stop();
  }, [channels, checkAll, stop]);

  const changeSources = useCallback((ids: TvSourceId[]) => {
    loadController.current?.abort();
    stop();
    manualController.current?.abort();
    setChannels([]);
    setAvailability({});
    setSourceIds(ids);
  }, [stop]);

  return { channels, availability, warnings, error, loading, ...queue, manualId, load, checkAll, checkOne, sourceIds, changeSources };
}
