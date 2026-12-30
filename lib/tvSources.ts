export const tvSources = [
  { id: 'original', name: 'Lista original' },
  { id: 'international', name: 'Internacional' },
  { id: 'spain', name: 'España' },
  { id: 'brazil', name: 'Brasil' },
  { id: 'manual', name: 'Canales añadidos' },
] as const;

export type TvSourceId = typeof tvSources[number]['id'];

export function isTvSourceId(value: string): value is TvSourceId {
  return tvSources.some(source => source.id === value);
}
