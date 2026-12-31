'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Availability } from '../../shared/availability';

type Job<T> = { items: T[]; cursor: number; force: boolean };

export function useVerificationQueue<T>(
  check: (item: T, force: boolean, signal: AbortSignal) => Promise<Availability | null>,
  accept: (items: T[], results: (Availability | null)[]) => void,
  fail: (error: unknown) => void,
) {
  const callbacks = useRef({ check, accept, fail });
  callbacks.current = { check, accept, fail };
  const job = useRef<Job<T> | null>(null);
  const controller = useRef<AbortController | null>(null);
  const [checking, setChecking] = useState(false);
  const [paused, setPaused] = useState(false);
  const [completed, setCompleted] = useState(0);
  const [total, setTotal] = useState(0);

  const run = useCallback(async () => {
    const current = job.current;
    if (!current || controller.current) return;
    const active = new AbortController();
    controller.current = active;
    setChecking(true);
    setPaused(false);
    try {
      while (current.cursor < current.items.length) {
        const batch = current.items.slice(current.cursor, current.cursor + 2);
        const results = await Promise.all(batch.map(item => callbacks.current.check(item, current.force, active.signal)));
        if (active.signal.aborted || job.current !== current) return;
        callbacks.current.accept(batch, results);
        current.cursor += batch.length;
        setCompleted(current.cursor);
      }
      if (job.current === current) job.current = null;
    } catch (error) {
      if (!active.signal.aborted) {
        active.abort();
        setPaused(true);
        callbacks.current.fail(error);
      }
    } finally {
      if (controller.current === active) {
        controller.current = null;
        setChecking(false);
      }
    }
  }, []);

  const stop = useCallback(() => {
    controller.current?.abort();
    controller.current = null;
    job.current = null;
    setChecking(false);
    setPaused(false);
    setCompleted(0);
    setTotal(0);
  }, []);

  const pause = useCallback(() => {
    if (!job.current || !controller.current) return;
    controller.current.abort();
    controller.current = null;
    setChecking(false);
    setPaused(true);
  }, []);

  const start = useCallback((items: T[], force = false) => {
    stop();
    if (!items.length) return;
    job.current = { items, cursor: 0, force };
    setCompleted(0);
    setTotal(items.length);
    void run();
  }, [run, stop]);

  useEffect(() => () => { controller.current?.abort(); }, []);
  return { checking, paused, completed, total, start, pause, resume: run, stop };
}
