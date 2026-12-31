'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { VodEntry } from '../../shared/vodModel';
import type { Availability } from '../../shared/availability';
import { requestCheck } from '../../shared/requestCheck';
import { useVerificationQueue } from './useVerificationQueue';

type VodPage = { enabled: boolean; source: string; items: VodEntry[]; total: number; version?: string; warning?: string; updatedAt?: string };

export function useVodCatalog() {
  const [selected, setSelected] = useState(true);
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [source, setSource] = useState('https://gist.github.com/tricolorpaulista/aab8e2f3e7d146752ac81870f26f4722');
  const [items, setItems] = useState<VodEntry[]>([]);
  const [availability, setAvailability] = useState<Record<string, Availability>>({});
  const [error, setError] = useState('');
  const [warning, setWarning] = useState('');
  const [loading, setLoading] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<string>();
  const [manualId, setManualId] = useState<string | null>(null);
  const loader = useRef<AbortController | null>(null);
  const manual = useRef<AbortController | null>(null);
  const version = useRef<string | undefined>(undefined);
  const queue = useVerificationQueue<VodEntry>(
    async (item, force, signal) => {
      const result = await requestCheck('/api/vod/check', item.id, force, signal);
      if (!result) throw new Error('Un contenido ya no figura en la fuente. Actualiza la lista.');
      return result;
    },
    (batch, results) => {
      if (results.some(result => result === null)) setError('Algunos contenidos ya no figuran en la fuente. Actualiza la lista.');
      setAvailability(previous => {
        const next = { ...previous };
        batch.forEach((item, index) => {
          const result = results[index];
          if (result && (!next[item.id] || next[item.id].checkedAt <= result.checkedAt)) next[item.id] = result;
        });
        return next;
      });
    },
    reason => {
      setError(reason instanceof Error ? reason.message : 'Error al comprobar VOD.');
    },
  );
  const { stop } = queue;

  const load = useCallback(async (refresh = false, background = false) => {
    loader.current?.abort();
    if (!background) {
      stop();
      manual.current?.abort();
      setManualId(null);
    }
    setError('');
    if (!selected) {
      setItems([]);
      setAvailability({});
      setWarning('');
      version.current = undefined;
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    loader.current = controller;
    setLoading(true);
    try {
      const readPage = async (params: URLSearchParams): Promise<VodPage> => {
        const response = await fetch(`/api/vod/catalog?${params}`, { cache: 'no-store', signal: controller.signal });
        const body = await response.json();
        if (!response.ok) throw new Error(body.error || 'No se pudo cargar VOD.');
        return body as VodPage;
      };
      const first = await readPage(new URLSearchParams(refresh ? { refresh: '1' } : {}));
      setEnabled(first.enabled);
      setSource(first.source);
      setUpdatedAt(first.updatedAt);
      if (background && version.current && version.current === first.version) {
        setWarning(first.warning || '');
        return;
      }
      const all = [...first.items];
      while (all.length < first.total) {
        if (!first.version) throw new Error('El catálogo VOD no tiene una versión válida.');
        const page = await readPage(new URLSearchParams({ offset: String(all.length), version: first.version }));
        if (!page.items.length) throw new Error('El catálogo VOD quedó incompleto.');
        all.push(...page.items);
      }
      if (!controller.signal.aborted) {
        if (!background || version.current !== first.version) {
          if (background) {
            stop();
            manual.current?.abort();
            setManualId(null);
          }
          setItems(all);
          setAvailability({});
          version.current = first.version;
        }
        setWarning(first.warning || '');
      }
    } catch (reason) {
      if (!controller.signal.aborted) {
        setError(reason instanceof Error ? reason.message : 'Error al cargar VOD.');
      }
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [selected, stop]);

  const checkAll = useCallback((list: VodEntry[], force = false) => {
    manual.current?.abort();
    setManualId(null);
    setError('');
    queue.start(list, force);
  }, [queue.start]);

  const checkOne = useCallback(async (item: VodEntry) => {
    if (manualId) return;
    const controller = new AbortController();
    manual.current = controller;
    setManualId(item.id);
    setError('');
    try {
      const result = await requestCheck('/api/vod/check', item.id, true, controller.signal);
      if (!controller.signal.aborted) {
        if (!result) setError('El contenido ya no figura en la fuente. Actualiza la lista.');
        else setAvailability(previous =>
          previous[item.id] && previous[item.id].checkedAt > result.checkedAt ? previous : { ...previous, [item.id]: result }
        );
      }
    } catch (reason) {
      if (!controller.signal.aborted) {
        setError(reason instanceof Error ? reason.message : 'Error al comprobar el contenido.');
      }
    } finally {
      if (manual.current === controller) setManualId(null);
    }
  }, [manualId]);

  useEffect(() => {
    void load();
    return () => { loader.current?.abort(); stop(); manual.current?.abort(); };
  }, [load, stop]);
  useEffect(() => {
    if (!selected) return;
    const timer = setInterval(() => void load(false, true), 300_000);
    return () => clearInterval(timer);
  }, [load, selected]);

  return { selected, setSelected, enabled, source, items, availability, error, warning, loading, ...queue, manualId, load, checkAll, checkOne, updatedAt };
}
