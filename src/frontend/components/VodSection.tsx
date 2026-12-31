'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { Availability } from '../../shared/availability';
import { groupVodItems, groupVodSeasons, isInformationalVod, visibleOriginalVod, vodCategories } from '../../shared/vodModel';
import type { VodEntry, VodGroup } from '../../shared/vodModel';
import { useVodCatalog } from '../hooks/useVodCatalog';
import { useVodLibrary } from '../hooks/useVodLibrary';
import Player from '../../modules/tv/components/Player';
import { playbackType } from '../../shared/playbackFormat';
import type { LocalVodEntry } from '../../modules/catalog/contentSources';
import type { WikidataLookup } from '../../shared/types/wikidata';

export type VodView = 'home' | 'movies' | 'series' | 'favorites' | 'history';
type Props = { search: string; view: VodView; localItems: LocalVodEntry[]; disabledOriginalViews: string[] };

function Poster({ item }: { item: VodEntry }) {
  const [failed, setFailed] = useState(false);
  return (
    <span className="vod-poster">
      {item.hasPoster && !failed
        ? <img src={item.localSource?.logo || `/api/vod/poster?id=${encodeURIComponent(item.id)}`} alt="" loading="lazy" onError={() => setFailed(true)} />
        : <span aria-hidden="true">M3UA</span>}
    </span>
  );
}

function GroupPoster({ group }: { group: VodGroup }) {
  const item = group.items.find(entry => entry.hasPoster) || group.items[0];
  return <Poster key={item.id} item={item} />;
}

function stateLabel(result?: Availability): string {
  return !result ? 'Pendiente' : result.status === 'active' ? 'Accesible desde el servidor' : result.status === 'inactive' ? 'No disponible' : 'Sin confirmar';
}

function formatPosition(seconds: number): string {
  const total = Math.floor(seconds);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function formatDuration(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  return hours ? `${hours} h ${minutes % 60} min` : `${minutes} min`;
}

export default function VodSection({ search, view, localItems, disabledOriginalViews }: Props) {
  const { selected, setSelected, enabled, source, items: serverItems, availability, error, warning, loading, checking, paused, completed, total, pause, resume, stop, manualId, load, checkAll, checkOne, updatedAt } = useVodCatalog();
  const items = useMemo(() => [...serverItems.filter(item => visibleOriginalVod(item, disabledOriginalViews)), ...localItems], [serverItems, localItems, disabledOriginalViews]);
  const { library, ready: libraryReady, error: libraryError, toggle, record } = useVodLibrary();
  const [kind, setKind] = useState('all');
  const [category, setCategory] = useState('');
  const [provider, setProvider] = useState('');
  const [limit, setLimit] = useState(24);
  const [seasonKey, setSeasonKey] = useState('');
  const [episodeLimit, setEpisodeLimit] = useState(30);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [playing, setPlaying] = useState<{ item: VodEntry; resumeAt: number; instance: number; streamUrl?: string } | null>(null);
  const [playbackError, setPlaybackError] = useState('');
  const [preparingId, setPreparingId] = useState<string | null>(null);
  const [metadata, setMetadata] = useState<{ key: string; loading: boolean; value?: WikidataLookup; error?: string } | null>(null);
  const playbackInstance = useRef(0);
  const detailRef = useRef<HTMLElement>(null);
  const title = { home: 'Cine y series', movies: 'Películas', series: 'Series', favorites: 'Favoritos', history: 'Historial' }[view];

  const counts = useMemo(() => items.reduce((result, item) => {
    const state = availability[item.id]?.status;
    if (state) { result.checked++; result[state]++; }
    return result;
  }, { checked: 0, active: 0, inactive: 0, unknown: 0 }), [items, availability]);
  const categories = useMemo(() => {
    const additional = Array.from(new Set(items.flatMap(item => item.categories).filter(value => !vodCategories.includes(value))));
    return [...vodCategories.filter(value => value !== 'Sin clasificar'), ...additional.sort((a, b) => a.localeCompare(b, 'es')), 'Sin clasificar'];
  }, [items]);
  const allGroups = useMemo(() => groupVodItems(items), [items]);
  const movies = useMemo(() => items.filter(item => item.kind === 'movie').length, [items]);
  const episodes = useMemo(() => items.filter(item => item.kind === 'episode').length, [items]);
  const series = useMemo(() => allGroups.filter(group => group.isSeries).length, [allGroups]);
  const failedItems = useMemo(() => items.filter(item => {
    const state = availability[item.id]?.status;
    return !isInformationalVod(item) && (state === 'inactive' || state === 'unknown');
  }), [items, availability]);
  const playableItems = useMemo(() => items.filter(item => !isInformationalVod(item)), [items]);
  const favorites = view === 'favorites' ? library.favorites : null;
  const history = view === 'history' ? library.history : null;
  const groups = useMemo(() => {
    const normalize = (value: string) => value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('es');
    const query = normalize(search.trim());
    const selectedKind = view === 'movies' ? 'movie' : view === 'series' ? 'series' : kind;
    const favoriteKeys = new Set(favorites || []);
    let result = allGroups.flatMap(group => {
      if (favorites && !favoriteKeys.has(group.key)) return [];
      const filtered = group.items.filter(item => {
        const isSeries = item.kind === 'episode' || item.kind === 'series';
        return !((selectedKind === 'movie' && item.kind !== 'movie') || (selectedKind === 'series' && !isSeries) ||
          (selectedKind === 'other' && item.kind !== 'other') || (category && !item.categories.includes(category)) ||
          (provider && !item.sources?.includes(provider) && item.source !== provider) ||
          (query && !normalize(`${item.title} ${item.seriesName || ''}`).includes(query)));
      });
      return filtered.length ? [{ ...group, items: filtered }] : [];
    });
    if (history) {
      const recent = (group: VodGroup) => group.items.reduce((latest, item) => Math.max(latest, history[item.id]?.updatedAt || 0), 0);
      result = result.filter(group => recent(group) > 0).sort((a, b) => recent(b) - recent(a));
    }
    return result;
  }, [allGroups, kind, category, provider, search, view, favorites, history]);
  const detail = groups.find(group => group.key === selectedKey);
  const metadataEntry = detail?.items.find(item => item.kind === 'movie') || detail?.items.find(item => item.kind === 'series' || item.kind === 'episode');
  const displayedMetadata = metadata?.key === detail?.key ? metadata : null;
  const seasons = useMemo(() => {
    if (!detail?.isSeries) return [];
    return groupVodSeasons(detail);
  }, [detail]);
  const activeSeason = seasons.find(season => (season.season === null ? 'unknown' : String(season.season)) === seasonKey) || seasons[0];
  const queue = useMemo(() => {
    if (!playing || playing.item.season === undefined || playing.item.episode === undefined) return [];
    const group = allGroups.find(value => value.items.some(item => item.id === playing.item.id));
    if (!group?.isSeries) return [];
    return groupVodSeasons(group).flatMap(season => season.items)
      .filter(item => item.season !== undefined && item.episode !== undefined && availability[item.id]?.status !== 'inactive');
  }, [allGroups, availability, playing]);
  const queueIndex = playing ? queue.findIndex(item => item.id === playing.item.id) : -1;
  const availableCategories = useMemo(() => new Set(items.flatMap(item => item.categories)), [items]);
  useEffect(() => { setLimit(24); setCategory(''); setKind('all'); setSelectedKey(null); }, [view]);
  useEffect(() => setLimit(24), [kind, category, provider, search]);
  useEffect(() => { setSeasonKey(''); setEpisodeLimit(30); }, [selectedKey]);
  useEffect(() => setEpisodeLimit(30), [seasonKey]);
  useEffect(() => { if (!selected) { setPlaying(previous => previous?.item.localSource ? previous : null); setSelectedKey(null); } }, [selected]);
  useEffect(() => {
    if (preparingId && !items.some(item => item.id === preparingId)) {
      playbackInstance.current++;
      setPreparingId(null);
    }
    setPlaying(previous => previous && !items.some(item => item.id === previous.item.id) ? null : previous);
  }, [items, preparingId]);

  useEffect(() => {
    if (!detail || !metadataEntry || !isInformationalVod(metadataEntry)) {
      setMetadata(null);
      return;
    }
    const controller = new AbortController();
    setMetadata({ key: detail.key, loading: true });
    void fetch(`/api/vod/metadata?id=${encodeURIComponent(metadataEntry.id)}`, { signal: controller.signal, cache: 'no-store' })
      .then(async response => {
        const body = await response.json();
        if (!response.ok) throw new Error(body.error || 'No se pudieron consultar los metadatos.');
        return body as WikidataLookup;
      })
      .then(value => { if (!controller.signal.aborted) setMetadata({ key: detail.key, loading: false, value }); })
      .catch(reason => {
        if (!controller.signal.aborted) setMetadata({
          key: detail.key, loading: false,
          error: reason instanceof Error ? reason.message : 'Metadatos no disponibles.',
        });
      });
    return () => controller.abort();
  }, [detail?.key, metadataEntry?.id]);

  const startPlaying = async (item: VodEntry) => {
    if (isInformationalVod(item)) return;
    const previous = library.history[item.id];
    const instance = ++playbackInstance.current;
    setPlaybackError('');
    setPreparingId(item.id);
    try {
      if (instance === playbackInstance.current) setPlaying({ item, resumeAt: previous && !previous.completed ? previous.position : 0, instance });
    } catch (reason) {
      if (instance === playbackInstance.current) setPlaybackError(reason instanceof Error ? reason.message : 'No se pudo preparar la reproducción.');
    } finally { if (instance === playbackInstance.current) setPreparingId(null); }
  };
  const closePlayer = () => {
    playbackInstance.current++;
    setPreparingId(null);
    setPlaybackError('');
    setPlaying(null);
  };
  const selectGroup = (key: string) => {
    setSelectedKey(key);
    requestAnimationFrame(() => {
      const detail = detailRef.current;
      if (detail) {
        const bounds = detail.getBoundingClientRect();
        if (bounds.top < 0 || bounds.top > window.innerHeight - 120) detail.scrollIntoView({ block: 'start' });
      }
    });
  };
  const renderActions = (item: VodEntry) => {
    if (isInformationalVod(item)) return <p className="vod-info-only">Ficha informativa · M3UA no reproduce este título.</p>;
    const result = availability[item.id];
    const progress = library.history[item.id];
    return (
      <div className="vod-item-actions">
        <span className={`availability-label status-${result?.status || 'pending'}`} title={result ? `${result.detail} Comprobado: ${new Date(result.checkedAt).toLocaleString('es')}` : undefined}>{stateLabel(result)}</span>
        {progress && <span className="vod-watch-info">Visto: {new Date(progress.updatedAt).toLocaleString('es')} · {progress.completed ? 'Terminado' : formatPosition(progress.position)}</span>}
        <button type="button" onClick={() => void startPlaying(item)} disabled={result?.status === 'inactive' || preparingId === item.id}>{preparingId === item.id ? 'Preparando...' : progress && !progress.completed && progress.position > 0 ? 'Continuar' : 'Reproducir'}</button>
        <button type="button" onClick={() => void checkOne(item)} disabled={manualId !== null || !!item.localSource} title={item.localSource ? 'Esta fuente no se comprueba desde el servidor.' : undefined}>
          {manualId === item.id ? 'Comprobando...' : 'Revalidar'}
        </button>
      </div>
    );
  };
  const renderCard = (group: VodGroup) => {
    const lastWatched = view === 'history' ? group.items.reduce<VodEntry | undefined>((latest, item) =>
      (library.history[item.id]?.updatedAt || 0) > (latest ? library.history[latest.id]?.updatedAt || 0 : 0) ? item : latest, undefined) : undefined;
    const metadataItem = group.items.find(item => item.year !== undefined) || group.items[0];
    return (
      <button key={group.key} type="button" className={`vod-card ${selectedKey === group.key ? 'vod-card-active' : ''}`} onClick={() => selectGroup(group.key)} aria-pressed={selectedKey === group.key}>
        <GroupPoster group={group} />
        <span className="vod-card-title">{group.title}</span>
        <span className="vod-card-meta">{group.isSeries ? 'Serie' : group.items[0].categories.join(' · ')}</span>
        {metadataItem.year !== undefined && <span className="vod-card-meta">{metadataItem.year}</span>}
        {group.isSeries && lastWatched && <span className="vod-card-meta">Último: {lastWatched.title}</span>}
      </button>
    );
  };
  const wikidata = displayedMetadata?.value?.status === 'matched' ? displayedMetadata.value : undefined;
  const detailYear = detail?.items.find(item => item.year !== undefined)?.year ?? wikidata?.year;
  const detailDuration = detail?.items.find(item => item.durationSeconds !== undefined)?.durationSeconds ?? wikidata?.durationSeconds;
  const detailGenres = Array.from(new Set([...(detail?.items[0].categories || []).filter(value => value !== 'Sin clasificar'), ...(wikidata?.genres || [])]));
  const detailDescription = detail?.isSeries
    ? detail.items.find(item => item.kind === 'series' && item.description)?.description || wikidata?.description
    : detail?.items[0].description || wikidata?.description;

  return (
    <>
      <div className="page-heading">
        <div>
          <p className="eyebrow"><span /> TU CATÁLOGO BAJO DEMANDA</p>
          <h1>{title}<span>.</span></h1>
          <p>Explora los títulos y metadatos de las fuentes autorizadas.</p>
        </div>
      </div>
      <details className="sources-details"><summary>Diagnóstico de contenido</summary><section className="verification-panel" aria-labelledby="vod-source-title">
        <div className="verification-top">
          <div>
            <p className="section-kicker">PROCEDENCIA Y AUTORIZACIÓN</p>
            <h2 id="vod-source-title">Fuentes VOD</h2>
            <p><a className="vod-source-link" href={source} target="_blank" rel="noreferrer">Cinema.m3u</a> · <a className="vod-source-link" href="https://gist.github.com/RaiserYT/44ad6818049969bd0dcc6507aad9782d" target="_blank" rel="noreferrer">RaiserYT</a>. Se conserva la procedencia; las películas y series son solo informativas.</p>
            <p>El progreso solo se conserva mientras esta sección está abierta.</p>
          </div>
          <div className="verification-actions">
            <label className="source-toggle"><input type="checkbox" checked={selected && enabled !== false} disabled={enabled === false} onChange={event => setSelected(event.target.checked)} /> Catálogo VOD activo</label>
            <button type="button" onClick={() => void load(true)} disabled={loading || !selected}>Actualizar fuente</button>
            <button type="button" onClick={() => void checkAll(serverItems.filter(item => !isInformationalVod(item)), true)} disabled={loading || checking || !playableItems.length}>{checking ? 'Comprobando vídeos abiertos...' : 'Comprobar vídeos abiertos'}</button>
            <button type="button" onClick={() => checkAll(groups.flatMap(group => group.items).filter(item => !isInformationalVod(item)), true)} disabled={loading || checking || !groups.some(group => group.items.some(item => !isInformationalVod(item)))}>Comprobar selección</button>
            <button type="button" onClick={() => void checkAll(failedItems, true)} disabled={loading || checking || !failedItems.length}>Repetir fallidos</button>
            <button type="button" onClick={pause} disabled={!checking}>Pausar</button>
            <button type="button" onClick={() => void resume()} disabled={!paused}>Reanudar</button>
            <button type="button" onClick={stop} disabled={!checking && !paused}>Detener</button>
          </div>
        </div>
        {!selected && <p className="catalog-notice">Esta fuente está desactivada en esta sesión.</p>}
        {selected ? <>
        {playableItems.length > 0 && <>
        <div className="verification-progress">
          <span>{counts.checked} de {playableItems.length} vídeos abiertos comprobados</span>
          <span>{playableItems.length ? Math.round(counts.checked / playableItems.length * 100) : 0}%</span>
        </div>
        <progress value={counts.checked} max={playableItems.length || 1} aria-label="Progreso de comprobación de vídeos abiertos" />
        {(checking || paused) && <p className="catalog-notice">Revisión actual: {completed} de {total}{paused ? ' (pausada)' : ''}.</p>}
        </>}
        <p className="catalog-notice">{movies} películas · {series} series · {episodes} episodios · Última actualización: {updatedAt ? new Date(updatedAt).toLocaleString('es') : 'sin datos'}</p>
        <p className="catalog-notice">Películas, series y episodios se muestran como fichas informativas: M3UA no consulta ni reproduce sus enlaces de vídeo.</p>
        {playableItems.length > 0 && <div className="verification-counts">
          <span><i className="dot-active" />{counts.active} accesibles desde el servidor</span>
          <span><i className="dot-inactive" />{counts.inactive} no disponibles</span>
          <span><i className="dot-unknown" />{counts.unknown} sin confirmar</span>
        </div>}
        </> : <p className="catalog-notice">Estadísticas no disponibles hasta cargar la fuente autorizada.</p>}
        {error && <p className="catalog-error" role="alert">{error}</p>}
        {warning && <p className="catalog-notice" role="status">{warning}</p>}
        {libraryError && <p className="catalog-error" role="alert">{libraryError}</p>}
      </section></details>
      {playbackError && <p className="catalog-error" role="alert">{playbackError}</p>}

      {playing && (
        <section className="vod-playback" aria-label="Reproductor VOD">
          <div className="section-heading">
            <div><p className="section-kicker">CONTENIDO SELECCIONADO</p><h2>{playing.item.title}</h2></div>
            <button type="button" className="vod-close" onClick={closePlayer}>Cerrar reproductor</button>
          </div>
          <Player key={playing.instance} streamUrl={playing.streamUrl || `/api/vod/media?id=${encodeURIComponent(playing.item.id)}`}
            sourceType={playbackType({ declared: playing.item.format })} inspectionUrl={playing.item.localSource ? undefined : `/api/media-info?kind=vod&id=${encodeURIComponent(playing.item.id)}`} resumeAt={playing.resumeAt}
            onProgress={(position, duration, completed) => record(playing.item.id, position, duration, completed)} />
          {queueIndex >= 0 && <div className="vod-episode-navigation">
            <button type="button" disabled={queueIndex === 0} onClick={() => startPlaying(queue[queueIndex - 1])}>Episodio anterior</button>
            <button type="button" disabled={queueIndex === queue.length - 1} onClick={() => startPlaying(queue[queueIndex + 1])}>Siguiente episodio</button>
          </div>}
        </section>
      )}

      {view === 'home' && !search && !category && kind === 'all' && <>
        <section className="vod-discovery" aria-label="Explorar por categoría">
          <h2>Explorar por categoría</h2>
          <div className="vod-category-links">
            {categories.filter(value => value !== 'Sin clasificar' && availableCategories.has(value)).slice(0, 10).map(value => (
              <button type="button" key={value} onClick={() => setCategory(value)}>{value}</button>
            ))}
          </div>
        </section>
        {[{ label: 'Explora películas', values: groups.filter(group => group.items[0].kind === 'movie') },
          { label: 'Explora series', values: groups.filter(group => group.isSeries) }].map(row => row.values.length > 0 && (
          <section className="vod-discovery" key={row.label} aria-label={row.label}>
            <h2>{row.label}</h2><div className="vod-shelf">{row.values.slice(0, 8).map(renderCard)}</div>
          </section>
        ))}
      </>}

      <div className="vod-layout">
        <section className="vod-catalog" aria-labelledby="vod-catalog-title">
          <div className="vod-catalog-heading"><div><p className="section-kicker">EXPLORA EL CATÁLOGO</p><h2 id="vod-catalog-title">Títulos</h2></div><span className="channel-count">{groups.length}</span></div>
          <div className="vod-filters">
            {view !== 'movies' && view !== 'series' && <label>Tipo
              <select value={kind} onChange={event => setKind(event.target.value)}>
                <option value="all">Todos</option><option value="movie">Películas</option><option value="series">Series</option><option value="other">Otros</option>
              </select>
            </label>}
            <label>Categoría
              <select value={category} onChange={event => setCategory(event.target.value)}>
                <option value="">Todas</option>{categories.map(value => <option key={value} value={value}>{value}</option>)}
              </select>
            </label>
            <label>Fuente
              <select value={provider} onChange={event => setProvider(event.target.value)}>
                <option value="">Todas</option>
                {Array.from(new Set(items.flatMap(item => item.sources || [item.source]))).sort().map(value => <option key={value} value={value}>{value}</option>)}
              </select>
            </label>
          </div>
          {groups.length === 0 && <p className="channels-loading">{loading ? 'Cargando catálogo...' : 'No hay contenidos para estos filtros.'}</p>}
          <div className="vod-grid">
            {groups.slice(0, limit).map(renderCard)}
          </div>
          {limit < groups.length && <button className="load-more" type="button" onClick={() => setLimit(previous => previous + 24)}>Mostrar más títulos</button>}
        </section>

        <aside ref={detailRef} className="vod-detail" aria-label="Ficha de contenido">
          {detail ? (
            <>
              <GroupPoster group={detail} />
              <p className="section-kicker">{detail.isSeries ? 'SERIE' : 'CONTENIDO VOD'}</p>
              <h2>{detail.title}</h2>
              <button className="vod-favorite" type="button" disabled={!libraryReady} aria-pressed={library.favorites.includes(detail.key)} onClick={() => toggle(detail.key)}>
                {library.favorites.includes(detail.key) ? 'Quitar de favoritos' : 'Añadir a favoritos'}
              </button>
              <p className="vod-detail-meta">Género: {detailGenres.length ? detailGenres.join(', ') : 'Sin dato disponible'}</p>
              {detailYear !== undefined && <p className="vod-detail-meta">Año: {detailYear}</p>}
              <p className="vod-detail-meta">Origen: {(detail.items[0].sources || [detail.items[0].source]).join(', ')}</p>
              {detailDuration !== undefined && <p className="vod-detail-meta">Duración: {formatDuration(detailDuration)}</p>}
              {displayedMetadata?.loading && <p className="vod-detail-meta" role="status">Consultando coincidencia exacta en Wikidata…</p>}
              {displayedMetadata?.error && <p className="catalog-error" role="status">{displayedMetadata.error}</p>}
              {displayedMetadata?.value?.status === 'not-found' && <p className="vod-detail-meta">No hay una coincidencia exacta verificada en Wikidata.</p>}
              {displayedMetadata?.value?.status === 'ambiguous' && <p className="vod-detail-meta">Wikidata devuelve varias coincidencias exactas; no se aplicaron metadatos.</p>}
              {wikidata?.sourceUrl && <p className="vod-detail-meta">Metadatos: <a href={wikidata.sourceUrl} target="_blank" rel="noreferrer">Wikidata</a> · {wikidata.attribution}</p>}
              {detail.items[0].language && <p className="vod-detail-meta">Idioma informado: {detail.items[0].language}</p>}
              {detailDescription && <p className="vod-description">{detailDescription}</p>}
              {isInformationalVod(detail.items[0]) && !detailDescription && <p className="vod-description">Sinopsis no disponible.</p>}
              {detail.isSeries && activeSeason ? (
                <section className="vod-season">
                  <label className="vod-season-picker">Temporada
                    <select value={activeSeason.season === null ? 'unknown' : String(activeSeason.season)} onChange={event => setSeasonKey(event.target.value)}>
                      {seasons.map(season => <option key={season.season ?? 'unknown'} value={season.season === null ? 'unknown' : String(season.season)}>
                        {season.season === null ? 'Temporada sin identificar' : `Temporada ${season.season}`}
                      </option>)}
                    </select>
                  </label>
                  {activeSeason.items.slice(0, episodeLimit).map(item => (
                    <div className="vod-episode" key={item.id}>
                      <p>{item.episode !== undefined ? `Episodio ${item.episode} · ` : ''}{item.title}</p>
                      {item.description && <p className="vod-description">{item.description}</p>}
                      {renderActions(item)}
                    </div>
                  ))}
                  {episodeLimit < activeSeason.items.length && <button className="load-more" type="button" onClick={() => setEpisodeLimit(previous => previous + 30)}>Mostrar más episodios</button>}
                </section>
              ) : !detail.isSeries && renderActions(detail.items[0])}
            </>
          ) : <p className="channels-loading">Selecciona un título para ver su ficha.</p>}
        </aside>
      </div>
    </>
  );
}
