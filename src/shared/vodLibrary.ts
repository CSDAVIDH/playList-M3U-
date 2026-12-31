export type WatchProgress = { position: number; duration: number; updatedAt: number; completed: boolean };
export type VodLibrary = { favorites: string[]; history: Record<string, WatchProgress> };

export function emptyLibrary(): VodLibrary {
  return { favorites: [], history: {} };
}

function validVodId(id: string): boolean {
  return /^[a-f0-9]{64}$/.test(id) ||
    (id.length <= 18443 && /^individual:(?:[A-Za-z0-9_.!~*'()-]|%[0-9A-F]{2})+$/.test(id));
}

export function readLibrary(value: string | null): VodLibrary {
  if (value === null) return emptyLibrary();
  const parsed: unknown = JSON.parse(value);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Datos guardados inválidos.');
  const data = parsed as Record<string, unknown>;
  if (!Array.isArray(data.favorites) || !data.favorites.every(key => typeof key === 'string' &&
      ((key.startsWith('item:') && validVodId(key.slice(5))) || /^series:[\s\S]+$/.test(key))) ||
      !data.history || typeof data.history !== 'object' || Array.isArray(data.history)) {
    throw new Error('Datos guardados inválidos.');
  }
  const history: Record<string, WatchProgress> = {};
  for (const [id, value] of Object.entries(data.history)) {
    if (!validVodId(id) || !value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Historial inválido.');
    const entry = value as Record<string, unknown>;
    if (typeof entry.position !== 'number' || !Number.isFinite(entry.position) || entry.position < 0 ||
        typeof entry.duration !== 'number' || !Number.isFinite(entry.duration) || entry.duration < 0 ||
        typeof entry.updatedAt !== 'number' || !Number.isFinite(entry.updatedAt) || entry.updatedAt < 0 ||
        typeof entry.completed !== 'boolean') throw new Error('Historial inválido.');
    history[id] = { position: entry.position, duration: entry.duration, updatedAt: entry.updatedAt, completed: entry.completed };
  }
  return { favorites: Array.from(new Set(data.favorites)), history };
}

export function toggleFavorite(library: VodLibrary, key: string): VodLibrary {
  return {
    ...library,
    favorites: library.favorites.includes(key) ? library.favorites.filter(item => item !== key) : [...library.favorites, key],
  };
}

export function updateWatchProgress(library: VodLibrary, id: string, position: number, duration: number, completed: boolean, now: number): VodLibrary {
  return {
    ...library,
    history: { ...library.history, [id]: { position: completed ? 0 : Math.max(0, position), duration: Math.max(0, duration), updatedAt: now, completed } },
  };
}
