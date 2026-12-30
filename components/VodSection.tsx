'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { Availability } from '../lib/availability';
import { groupVodItems, groupVodSeasons, vodCategories } from '../lib/vodModel';
import type { VodEntry, VodGroup } from '../lib/vodModel';
import { useVodCatalog } from '../lib/useVodCatalog';
import { useVodLibrary } from '../lib/useVodLibrary';
import Player from './Player';

export type VodView = 'home' | 'movies' | 'series' | 'favorites' | 'history';
type Props = { search: string; view: VodView };

function Poster({ item }: { item: VodEntry }) {
  const [failed, setFailed] = useState(false);
  return (
    <span className="vod-poster">
      {item.hasPoster && !failed
        ? <img src={`/api/vod/poster?id=${encodeURIComponent(item.id)}`} alt="" loading="lazy" onError={() => setFailed(true)} />
        : <span aria-hidden="true">M3UA</span>}
    </span>
  );
}

function GroupPoster({ group }: { group: VodGroup }) {
  const item = group.items.find(entry => entry.hasPoster) || group.items[0];
  return <Poster key={item.id} item={item} />;
}

function stateLabel(result?: Availability): string {
  return !result ? 'Pendiente' : result.status === 'active' ? 'Disponible' : result.status === 'inactive' ? 'No disponible' : 'Sin confirmar';
}

function formatPosition(seconds: number): string {
  const total = Math.floor(seconds);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

export default function VodSection({ search, view }: Props) {
  const { selected, setSelected, enabled, source, session, sessionError, authenticating, authenticate, signOut, readSession, items, availability, error, warning, loading, checking, paused, completed, total, pause, resume, stop, manualId, load, checkAll, checkOne, updatedAt } = useVodCatalog();
  const { library, ready: libraryReady, error: libraryError, toggle, record } = useVodLibrary();
  const [password, setPassword] = useState('');
  const [kind, setKind] = useState('all');
  const [category, setCategory] = useState('');
  const [status, setStatus] = useState('visible');
  const [limit, setLimit] = useState(24);
  const [seasonKey, setSeasonKey] = useState('');
  const [episodeLimit, setEpisodeLimit] = useState(30);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [playing, setPlaying] = useState<{ item: VodEntry; resumeAt: number; instance: number } | null>(null);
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
    return state === 'inactive' || state === 'unknown';
  }), [items, availability]);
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
        const state = availability[item.id]?.status;
        const isSeries = item.kind === 'episode' || item.kind === 'series';
        return !((selectedKind === 'movie' && item.kind !== 'movie') || (selectedKind === 'series' && !isSeries) ||
          (selectedKind === 'other' && item.kind !== 'other') || (category && !item.categories.includes(category)) ||
          (status === 'visible' && state === 'inactive') || (status === 'active' && state !== 'active') ||
          (status === 'inactive' && state !== 'inactive') || (status === 'unknown' && state && state !== 'unknown') ||
          (query && !normalize(`${item.title} ${item.seriesName || ''}`).includes(query)));
      });
      return filtered.length ? [{ ...group, items: filtered }] : [];
    });
    if (history) {
      const recent = (group: VodGroup) => group.items.reduce((latest, item) => Math.max(latest, history[item.id]?.updatedAt || 0), 0);
      result = result.filter(group => recent(group) > 0).sort((a, b) => recent(b) - recent(a));
    }
    return result;
  }, [allGroups, availability, kind, category, status, search, view, favorites, history]);
  const detail = groups.find(group => group.key === selectedKey);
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
  useEffect(() => setLimit(24), [kind, category, status, search]);
  useEffect(() => { setSeasonKey(''); setEpisodeLimit(30); }, [selectedKey]);
  useEffect(() => setEpisodeLimit(30), [seasonKey]);
  useEffect(() => { if (!selected || session !== 'ready') { setPlaying(null); setSelectedKey(null); } }, [selected, session]);

  const startPlaying = (item: VodEntry) => {
    const previous = library.history[item.id];
    setPlaying({ item, resumeAt: previous && !previous.completed ? previous.position : 0, instance: ++playbackInstance.current });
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
    const result = availability[item.id];
    const progress = library.history[item.id];
    return (
      <div className="vod-item-actions">
        <span className={`availability-label status-${result?.status || 'pending'}`} title={result ? `${result.detail} Comprobado: ${new Date(result.checkedAt).toLocaleString('es')}` : undefined}>{stateLabel(result)}</span>
        {progress && <span className="vod-watch-info">Visto: {new Date(progress.updatedAt).toLocaleString('es')} · {progress.completed ? 'Terminado' : formatPosition(progress.position)}</span>}
        <button type="button" onClick={() => startPlaying(item)} disabled={result?.status === 'inactive'}>{progress && !progress.completed && progress.position > 0 ? 'Continuar' : 'Reproducir'}</button>
        <button type="button" onClick={() => void checkOne(item)} disabled={manualId !== null}>
          {manualId === item.id ? 'Comprobando...' : 'Revalidar'}
        </button>
      </div>
    );
  };
  const renderCard = (group: VodGroup) => {
    const lastWatched = view === 'history' ? group.items.reduce<VodEntry | undefined>((latest, item) =>
      (library.history[item.id]?.updatedAt || 0) > (latest ? library.history[latest.id]?.updatedAt || 0 : 0) ? item : latest, undefined) : undefined;
    return (
      <button key={group.key} type="button" className={`vod-card ${selectedKey === group.key ? 'vod-card-active' : ''}`} onClick={() => selectGroup(group.key)} aria-pressed={selectedKey === group.key}>
        <GroupPoster group={group} />
        <span className="vod-card-title">{group.title}</span>
        <span className="vod-card-meta">{group.isSeries ? 'Serie' : group.items[0].categories.join(' · ')}</span>
        {group.isSeries && lastWatched && <span className="vod-card-meta">Último: {lastWatched.title}</span>}
      </button>
    );
  };

  return (
    <>
      <div className="page-heading">
        <div>
          <p className="eyebrow"><span /> TU CATÁLOGO BAJO DEMANDA</p>
          <h1>{title}<span>.</span></h1>
          <p>Explora los títulos y metadatos de las fuentes autorizadas.</p>
        </div>
      </div>
      <section className="verification-panel" aria-labelledby="vod-source-title">
        <div className="verification-top">
          <div>
            <p className="section-kicker">PROCEDENCIA Y AUTORIZACIÓN</p>
            <h2 id="vod-source-title">Fuente Cinema.m3u</h2>
            <p><a className="vod-source-link" href={source} target="_blank" rel="noreferrer">Consultar la fuente original</a>. La habilitación requiere autorización del administrador.</p>
          </div>
          <div className="verification-actions">
            <label className="source-toggle"><input type="checkbox" checked={selected && enabled !== false} disabled={enabled === false} onChange={event => setSelected(event.target.checked)} /> Fuente seleccionada</label>
            <button type="button" onClick={() => void load(true)} disabled={loading || !selected || session !== 'ready'}>Actualizar fuente</button>
            <button type="button" onClick={() => void checkAll(items, true)} disabled={loading || checking || !items.length}>{checking ? 'Comprobando...' : 'Comprobar todos'}</button>
            <button type="button" onClick={() => checkAll(groups.flatMap(group => group.items), true)} disabled={loading || checking || !groups.length}>Comprobar selección</button>
            <button type="button" onClick={() => checkAll(failedItems, true)} disabled={loading || checking || !failedItems.length}>Repetir fallidos</button>
            <button type="button" onClick={pause} disabled={!checking}>Pausar</button>
            <button type="button" onClick={() => void resume()} disabled={!paused}>Reanudar</button>
            <button type="button" onClick={stop} disabled={!checking && !paused}>Detener</button>
            {session === 'ready' && <button type="button" onClick={() => void signOut()}>Cerrar sesión VOD</button>}
          </div>
        </div>
        {enabled === false && <p className="catalog-notice">Fuente desactivada: configura VOD_CINEMA_AUTHORIZED únicamente tras verificar los derechos.</p>}
        {session === 'unconfigured' && <p className="catalog-notice">Configura VOD_PROXY_SECRET y VOD_ACCESS_PASSWORD en el servidor antes de iniciar sesión.</p>}
        {session === 'loading' && <p className="catalog-notice">Consultando la configuración VOD...</p>}
        {session === 'locked' && <p className="catalog-notice">Inicia sesión para cargar el catálogo y sus verificaciones.</p>}
        {session === 'error' && <button className="vod-close" type="button" onClick={() => void readSession()}>Reintentar</button>}
        {session === 'locked' && (
          <form className="vod-login" onSubmit={event => {
            event.preventDefault();
            const value = password;
            setPassword('');
            void authenticate(value);
          }}>
            <label>Clave de acceso VOD
              <input type="password" autoComplete="current-password" value={password} onChange={event => setPassword(event.target.value)} required />
            </label>
            <button type="submit" disabled={authenticating}>{authenticating ? 'Accediendo...' : 'Iniciar sesión'}</button>
          </form>
        )}
        {!selected && <p className="catalog-notice">Esta fuente está desactivada en esta sesión.</p>}
        {sessionError && <p className="catalog-error" role="alert">{sessionError}</p>}
        {session === 'ready' && selected ? <>
        <div className="verification-progress">
          <span>{checking || paused ? `${completed} de ${total} procesados en esta revisión${paused ? ' (pausada)' : ''}` : `${counts.checked} de ${items.length} comprobados`}</span>
          <span>{checking || paused ? Math.round(completed / total * 100) : items.length ? Math.round(counts.checked / items.length * 100) : 0}%</span>
        </div>
        <progress value={checking || paused ? completed : counts.checked} max={(checking || paused ? total : items.length) || 1} aria-label="Progreso de comprobación VOD" />
        <p className="catalog-notice">{movies} películas · {series} series · {episodes} episodios · Última actualización: {updatedAt ? new Date(updatedAt).toLocaleString('es') : 'sin datos'}</p>
        <div className="verification-counts">
          <span><i className="dot-active" />{counts.active} disponibles</span>
          <span><i className="dot-inactive" />{counts.inactive} no disponibles</span>
          <span><i className="dot-unknown" />{counts.unknown} sin confirmar</span>
        </div>
        </> : <p className="catalog-notice">Estadísticas no disponibles hasta cargar la fuente autorizada.</p>}
        {error && <p className="catalog-error" role="alert">{error}</p>}
        {warning && <p className="catalog-notice" role="status">{warning}</p>}
        {libraryError && <p className="catalog-error" role="alert">{libraryError}</p>}
      </section>

      {playing && (
        <section className="vod-playback" aria-label="Reproductor VOD">
          <div className="section-heading">
            <div><p className="section-kicker">CONTENIDO SELECCIONADO</p><h2>{playing.item.title}</h2></div>
            <button type="button" className="vod-close" onClick={() => setPlaying(null)}>Cerrar reproductor</button>
          </div>
          <Player key={playing.instance} streamUrl={`/api/vod/media?id=${encodeURIComponent(playing.item.id)}`}
            sourceType={playing.item.format === 'hls' ? 'hls' : 'file'} resumeAt={playing.resumeAt}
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
            <label>Disponibilidad
              <select value={status} onChange={event => setStatus(event.target.value)}>
                <option value="visible">Disponibles y sin confirmar</option><option value="active">Disponibles</option>
                <option value="unknown">Sin confirmar y pendientes</option><option value="inactive">No disponibles</option><option value="all">Todos</option>
              </select>
            </label>
          </div>
          {groups.length === 0 && <p className="channels-loading">{session !== 'ready' ? 'Inicia sesión para consultar el catálogo autorizado.' : loading ? 'Cargando catálogo...' : 'No hay contenidos para estos filtros.'}</p>}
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
              <p className="vod-detail-meta">Categoría: {detail.items[0].categories.join(', ')}</p>
              <p className="vod-detail-meta">Origen: {detail.items[0].source}</p>
              {(detail.isSeries ? detail.items.find(item => item.kind === 'series' && item.description)?.description : detail.items[0].description) &&
                <p className="vod-description">{detail.isSeries ? detail.items.find(item => item.kind === 'series' && item.description)?.description : detail.items[0].description}</p>}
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
                      <p>{item.title}</p>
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
