'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { CatalogChannel, SourceImportState } from '../../shared/types/tvCatalog';
import type { JobResult, TvJob } from '../../shared/types/tvJobs';
import { requestCheck } from '../../shared/requestCheck';
import { isTvSourceId, tvSources, TvSourceId } from '../../modules/tv/tvSources';
import { useVerificationQueue } from './useVerificationQueue';
import { combineStoredTvAvailability, confirmTvPlayback, mergeTvResult, readTvAvailability, tvAvailabilityKey } from '../../modules/tv/tvAvailability';
import type { TvAvailability } from '../../modules/tv/tvAvailability';

type CatalogResponse = { channels: CatalogChannel[]; total: number; version: string; warnings: string[]; sourceStates: Partial<Record<TvSourceId, SourceImportState>> };
type QueueMode = 'loading' | 'local' | 'persistent';

export function useCatalog() {
  const [sourceIds, setSourceIds] = useState<TvSourceId[]>(() => tvSources.filter(source => source.enabledByDefault).map(source => source.id));
  const [preferencesReady, setPreferencesReady] = useState(false);
  const [preferenceError, setPreferenceError] = useState('');
  const [sourceStates, setSourceStates] = useState<Partial<Record<TvSourceId, SourceImportState>>>({});
  const [refreshingSource, setRefreshingSource] = useState<TvSourceId | null>(null);
  const sourceIdsRef = useRef(sourceIds);
  sourceIdsRef.current = sourceIds;
  const [channels, setChannels] = useState<CatalogChannel[]>([]);
  const [availability, setAvailability] = useState<TvAvailability>({});
  const [availabilityReady, setAvailabilityReady] = useState(false);
  const [availabilityError, setAvailabilityError] = useState('');
  const availabilityRef = useRef(availability);
  availabilityRef.current = availability;
  const [warnings, setWarnings] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [manualId, setManualId] = useState<string | null>(null);
  const [mode, setMode] = useState<QueueMode>('loading');
  const [job, setJob] = useState<TvJob | null>(null);
  const [localJob, setLocalJob] = useState<TvJob | null>(null);
  const [starting, setStarting] = useState(false);
  const jobRef = useRef<string | null>(null);
  const offsetRef = useRef(0);
  const loadController = useRef<AbortController | null>(null);
  const manualController = useRef<AbortController | null>(null);

  const localQueue = useVerificationQueue<CatalogChannel>(
    (item, force, signal) => requestCheck('/api/check', item.id, force, signal, sourceIdsRef.current),
    (batch, results) => {
      setAvailability(previous => {
        const next = { ...previous };
        batch.forEach((item, index) => {
          const result = results[index];
          if (result) next[item.id] = mergeTvResult(next[item.id], result);
        });
        return next;
      });
      setLocalJob(previous => {
        if (!previous) return previous;
        const processed = previous.processed + results.length;
        const now = new Date().toISOString();
        return {
          ...previous, processed,
          active: previous.active + results.filter(result => result?.status === 'active').length,
          inactive: previous.inactive + results.filter(result => result?.status === 'inactive').length,
          unknown: previous.unknown + results.filter(result => result?.status === 'unknown').length,
          errors: previous.errors + results.filter(result => result === null).length,
          status: processed === previous.total ? 'completed' : 'processing',
          updatedAt: now, finishedAt: processed === previous.total ? now : '',
        };
      });
    },
    reason => {
      setError(reason instanceof Error ? reason.message : 'No se pudo comprobar el canal.');
      setLocalJob(previous => {
        if (!previous) return null;
        const now = new Date().toISOString();
        return { ...previous, status: 'failed', errors: previous.errors + 1, updatedAt: now, finishedAt: now };
      });
    },
  );
  const { stop: stopLocal, start: startLocal } = localQueue;

  const load = useCallback(async (refresh = false) => {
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
      setSourceStates(previous => ({ ...previous, ...first.sourceStates }));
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
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : 'Error al cargar las listas.');
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [sourceIds]);

  const refreshSource = useCallback(async (id: TvSourceId) => {
    setRefreshingSource(id);
    setError('');
    try {
      const params = new URLSearchParams({ sources: id, refresh: '1' });
      const response = await fetch(`/api/catalog?${params}`, { cache: 'no-store' });
      const result: CatalogResponse & { error?: string } = await response.json();
      if (!response.ok) throw new Error(result.error || 'No se pudo actualizar la fuente.');
      setSourceStates(previous => ({ ...previous, ...result.sourceStates }));
      setWarnings(result.warnings);
      if (sourceIds.includes(id)) await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'No se pudo actualizar la fuente.');
    } finally { setRefreshingSource(null); }
  }, [load, sourceIds]);

  const checkAll = useCallback(async (list: CatalogChannel[], all = false) => {
    if (mode !== 'persistent') {
      if (!list.length) return;
      const now = new Date().toISOString();
      setError('');
      setLocalJob({ id: 'local', status: 'pending', total: list.length, processed: 0, active: 0, inactive: 0, unknown: 0, errors: 0, generation: 0, createdAt: now, updatedAt: now, finishedAt: '' });
      startLocal(list, true);
      return;
    }
    setStarting(true);
    setError('');
    try {
      const response = await fetch('/api/admin/tv-jobs', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sources: sourceIdsRef.current, ...(all ? {} : { ids: list.map(channel => channel.id) }) }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || 'No se pudo iniciar el trabajo.');
      jobRef.current = null;
      offsetRef.current = 0;
      setJob(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'No se pudo iniciar el trabajo.');
    } finally { setStarting(false); }
  }, [mode, startLocal]);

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
        else setAvailability(previous => ({ ...previous, [channel.id]: mergeTvResult(previous[channel.id], result) }));
      }
    } catch (reason) {
      if (!controller.signal.aborted) {
        setError(reason instanceof Error ? reason.message : 'Error al comprobar el canal.');
      }
    } finally {
      if (manualController.current === controller) setManualId(null);
    }
  }, [manualId]);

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

  useEffect(() => {
    try {
      const saved = localStorage.getItem('m3ua-tv-sources');
      if (saved !== null) {
        const parsed: unknown = JSON.parse(saved);
        if (!Array.isArray(parsed) || !parsed.every((id: unknown) => typeof id === 'string' && isTvSourceId(id))) {
          throw new Error('Selección de fuentes guardada inválida.');
        }
        setSourceIds(Array.from(new Set(parsed as TvSourceId[])));
      }
    } catch (reason) {
      setPreferenceError(reason instanceof Error ? reason.message : 'No se pudo recuperar la selección de fuentes.');
    } finally { setPreferencesReady(true); }
  }, []);

  useEffect(() => {
    if (!preferencesReady) return;
    void load();
    return () => { loadController.current?.abort(); manualController.current?.abort(); stopLocal(); };
  }, [load, stopLocal, preferencesReady]);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const sessionResponse = await fetch('/api/admin/session', { cache: 'no-store', signal: controller.signal });
        const session: { authenticated?: boolean } = await sessionResponse.json();
        if (!sessionResponse.ok) throw new Error('No se pudo consultar la sesión administrativa.');
        if (!session.authenticated) {
          setMode('local');
          setJob(null);
          timer = setTimeout(poll, 30000);
          return;
        }
        const response = await fetch(`/api/admin/tv-jobs?offset=${offsetRef.current}`, { cache: 'no-store', signal: controller.signal });
        const body: { mode?: 'local' | 'persistent'; job?: TvJob | null; results?: JobResult[]; error?: string } = await response.json();
        if (!response.ok) throw new Error(body.error || 'No se pudo consultar el trabajo.');
        if (body.mode !== 'local' && body.mode !== 'persistent') throw new Error('Modo de comprobación inválido.');
        setMode(body.mode);
        if (body.mode === 'local') {
          setJob(null);
          timer = setTimeout(poll, 30000);
          return;
        }
        if (body.job && body.job.id !== jobRef.current) {
          jobRef.current = body.job.id;
          offsetRef.current = 0;
          setJob(body.job);
          timer = setTimeout(poll, 0);
          return;
        }
        setJob(body.job || null);
        const results = body.results || [];
        offsetRef.current += results.length;
        if (results.length) setAvailability(previous => {
          const next = { ...previous };
          results.forEach(({ id, result }) => {
            next[id] = mergeTvResult(next[id], result);
          });
          return next;
        });
        timer = setTimeout(poll, body.job && offsetRef.current < body.job.processed ? 0 : 3000);
      } catch (reason) {
        if (!controller.signal.aborted) {
          setError(reason instanceof Error ? reason.message : 'No se pudo consultar el trabajo.');
          timer = setTimeout(poll, 10000);
        }
      }
    };
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, []);

  const changeSources = useCallback((ids: TvSourceId[]) => {
    loadController.current?.abort();
    manualController.current?.abort();
    stopLocal();
    setLocalJob(null);
    setChannels([]);
    setSourceIds(ids);
    try { localStorage.setItem('m3ua-tv-sources', JSON.stringify(ids)); setPreferenceError(''); }
    catch { setPreferenceError('No se pudo guardar la selección de fuentes en este navegador.'); }
  }, [stopLocal]);

  return {
    channels, availability, warnings, error, loading, checking: starting || localQueue.checking || (mode === 'persistent' && (job?.status === 'pending' || job?.status === 'processing')),
    manualId, load, refreshSource, refreshingSource, sourceStates, preferenceError, availabilityError, checkAll, checkOne, playbackStarted, sourceIds, changeSources, mode, job: mode === 'local' ? localJob : job,
  };
}
