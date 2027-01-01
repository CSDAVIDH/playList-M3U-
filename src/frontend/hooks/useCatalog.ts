'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { CatalogChannel, SourceImportState } from '../../shared/types/tvCatalog';
import type { PublicStation } from '../../shared/types/publicStation';
import type { JobResult, TvJob } from '../../shared/types/tvJobs';
import { requestCheck } from '../../shared/requestCheck';
import { isTvSourceId, tvSources, TvSourceId } from '../../modules/tv/tvSources';
import { useVerificationQueue } from './useVerificationQueue';
import { mergeTvResult } from '../../modules/tv/tvAvailability';
import type { TvAvailability } from '../../modules/tv/tvAvailability';

type QueueMode = 'loading' | 'local' | 'persistent';
const sourcePreferenceKey = 'm3ua-tv-sources-v2';

async function publicChannel(station: PublicStation): Promise<CatalogChannel> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${station.type}\n${station.streamUrl}`));
  const id = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
  return {
    id, name: station.name, url: station.streamUrl, tvgLogo: station.logo || undefined,
    language: station.language || undefined, groupTitle: station.category || undefined,
    countries: station.country ? [station.country] : [], categories: station.category ? [station.category] : [],
    sourceIds: [], alternatives: [{ id, url: station.streamUrl, sourceIds: [] }],
  };
}

export function useCatalog() {
  const [sourceIds, setSourceIds] = useState<TvSourceId[]>(() => tvSources.map(source => source.id));
  const [preferencesReady, setPreferencesReady] = useState(false);
  const [preferenceError, setPreferenceError] = useState('');
  const [sourceStates, setSourceStates] = useState<Partial<Record<TvSourceId, SourceImportState>>>({});
  const [refreshingSource, setRefreshingSource] = useState<TvSourceId | null>(null);
  const sourceIdsRef = useRef(sourceIds);
  sourceIdsRef.current = sourceIds;
  const [channels, setChannels] = useState<CatalogChannel[]>([]);
  const [radioChannels, setRadioChannels] = useState<CatalogChannel[]>([]);
  const [availability, setAvailability] = useState<TvAvailability>({});
  const availabilityError = '';
  const [warnings, setWarnings] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [manualId, setManualId] = useState<string | null>(null);
  const [mode, setMode] = useState<QueueMode>('loading');
  const [ownerSession, setOwnerSession] = useState(false);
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
      const readPage = async (params: URLSearchParams): Promise<PublicStation[]> => {
        const response = await fetch(`/api/catalog?${params}`, { signal: controller.signal, cache: 'no-store' });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || 'No se pudo cargar el catálogo.');
        if (!Array.isArray(result)) throw new Error('El catálogo recibido no es válido.');
        return result;
      };
      const firstParams = new URLSearchParams({ sources: sourceIds.join(',') });
      if (refresh) firstParams.set('refresh', '1');
      const stations = await readPage(firstParams);
      const [tv, radio] = await Promise.all([
        Promise.all(stations.filter(station => station.type === 'tv').map(publicChannel)),
        Promise.all(stations.filter(station => station.type === 'radio').map(publicChannel)),
      ]);
      setChannels(tv);
      setRadioChannels(radio);
      setWarnings([]);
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
      const response = await fetch('/api/admin/staging', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'refresh', sourceId: id }),
      });
      const result: { outcome?: string; error?: string; checkedAt?: string; entries?: number } = await response.json();
      if (!response.ok || !['valid', 'manual_reference'].includes(result.outcome || '') ||
          typeof result.checkedAt !== 'string' || typeof result.entries !== 'number' ||
          !Number.isSafeInteger(result.entries) || result.entries < 0) {
        throw new Error(result.error || 'La fuente no devolvió una lista válida; se conserva la captura anterior.');
      }
      const checkedAt = result.checkedAt;
      const count = result.entries;
      setSourceStates(previous => ({ ...previous, [id]: {
        status: 'ok', checkedAt, updatedAt: checkedAt, count,
      } }));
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

  useEffect(() => {
    try {
      const saved = localStorage.getItem(sourcePreferenceKey);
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
      clearTimeout(timer);
      try {
        const sessionResponse = await fetch('/api/admin/session', { cache: 'no-store', signal: controller.signal });
        const session: { authenticated?: boolean } = await sessionResponse.json();
        if (!sessionResponse.ok) throw new Error('No se pudo consultar la sesión administrativa.');
        setOwnerSession(session.authenticated === true);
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
          setOwnerSession(false);
          setError(reason instanceof Error ? reason.message : 'No se pudo consultar el trabajo.');
          timer = setTimeout(poll, 10000);
        }
      }
    };
    void poll();
    window.addEventListener('m3ua:admin-session-changed', poll);
    return () => { controller.abort(); clearTimeout(timer); window.removeEventListener('m3ua:admin-session-changed', poll); };
  }, []);

  const changeSources = useCallback((ids: TvSourceId[]) => {
    loadController.current?.abort();
    manualController.current?.abort();
    stopLocal();
    setLocalJob(null);
    setChannels([]);
    setRadioChannels([]);
    setSourceIds(ids);
    try { localStorage.setItem(sourcePreferenceKey, JSON.stringify(ids)); setPreferenceError(''); }
    catch { setPreferenceError('No se pudo guardar la selección de fuentes en este navegador.'); }
  }, [stopLocal]);

  return {
    channels, radioChannels, availability, warnings, error, loading, checking: starting || localQueue.checking || (mode === 'persistent' && (job?.status === 'pending' || job?.status === 'processing')),
    manualId, ownerSession, load, refreshSource, refreshingSource, sourceStates, preferenceError, availabilityError, checkAll, checkOne, sourceIds, changeSources, mode, job: mode === 'local' ? localJob : job,
  };
}
