import 'server-only';

const windows = new Map<string, { started: number; count: number }>();
const active = new Map<string, number>();
const items = new Set<string>();

export function allowLocal(key: string, limit: number, periodMs: number): boolean {
  const now = Date.now();
  let window = windows.get(key);
  if (!window || now - window.started >= periodMs) {
    window = { started: now, count: 0 };
    windows.set(key, window);
  }
  if (window.count >= limit) return false;
  window.count++;
  return true;
}

export function acquireLocal(key: string, limit: number, item?: string): (() => void) | null {
  if ((active.get(key) || 0) >= limit || (item && items.has(item))) return null;
  active.set(key, (active.get(key) || 0) + 1);
  if (item) items.add(item);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (active.get(key) || 1) - 1;
    if (remaining) active.set(key, remaining); else active.delete(key);
    if (item) items.delete(item);
  };
}
