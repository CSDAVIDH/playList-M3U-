"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { CatalogChannel } from "../lib/catalog";
import { playbackType } from "../lib/playbackFormat";
import { useCatalog } from "../lib/useCatalog";
import { confirmJsonChannelPlayback, localTvChannels } from "../lib/jsonCatalog";
import { useJsonCatalog } from "../lib/useJsonCatalog";
import { prepareContentPlayback, useContentSources } from "../lib/useContentSources";
import { sourceTvChannels, sourceVodEntries } from "../lib/contentSources";
import { individualLiveChannels, individualVodEntries } from "../lib/individualCatalog";
import { useIndividualCatalog } from "../lib/useIndividualCatalog";
import Player from "../components/Player";
import ChannelList from "../components/ChannelList";
import VodSection from "../components/VodSection";
import OwnerAccess from "../components/OwnerAccess";
import JsonCatalogReview from "../components/JsonCatalogReview";
import ContentSourceSettings from "../components/ContentSourceSettings";
import IndividualCatalogSettings from "../components/IndividualCatalogSettings";
import type { VodView } from "../components/VodSection";
import { sourceRegistry, tvSources } from "../lib/tvSources";

type IconName = "home" | "tv" | "heart" | "grid" | "list" | "search" | "settings";
type SourceInspection = { checkedAt: string; total: number; titled: number; withPoster: number; duplicateUrls: number };

const iconPaths: Record<IconName, string> = {
  home: "M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z",
  tv: "M4 7h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2ZM8 3l4 4 4-4",
  heart: "M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1.1-1.1a5.5 5.5 0 0 0-7.8 7.8L12 21l8.8-8.6a5.5 5.5 0 0 0 0-7.8Z",
  grid: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z",
  list: "M4 6h16M4 12h16M4 18h10",
  search: "M21 21l-4.4-4.4M19 11a8 8 0 1 1-16 0 8 8 0 0 1 16 0Z",
  settings: "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1-1.8 3.1-.2-.1a1.7 1.7 0 0 0-2 .7l-.1.2h-3.5l-.1-.2a1.7 1.7 0 0 0-2-.7l-.2.1-1.8-3.1.1-.1a1.7 1.7 0 0 0 .3-1.9l-.2-.2-1.9-.3v-3.6l1.9-.3.2-.2a1.7 1.7 0 0 0-.3-1.9l-.1-.1 1.8-3.1.2.1a1.7 1.7 0 0 0 2-.7l.1-.2h3.5l.1.2a1.7 1.7 0 0 0 2 .7l.2-.1 1.8 3.1-.1.1a1.7 1.7 0 0 0-.3 1.9l.2.2 1.9.3v3.6l-1.9.3z",
};

function Icon({ name }: { name: IconName }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={iconPaths[name]} />
    </svg>
  );
}

export default function Home() {
  const [currentChannel, setCurrentChannel] = useState<CatalogChannel | null>(null);
  const [search, setSearch] = useState("");
  const [section, setSection] = useState<"tv" | "radio" | "settings" | VodView>("tv");
  const [country, setCountry] = useState("");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [selectionError, setSelectionError] = useState("");
  const { channels, availability, warnings, error, loading, checking, manualId, load, refreshSource, refreshingSource, sourceStates, preferenceError, availabilityError, checkAll, checkOne, playbackStarted, sourceIds, changeSources, mode, job } = useCatalog();
  const jsonCatalog = useJsonCatalog();
  const contentSources = useContentSources();
  const individuals = useIndividualCatalog();
  const [preparedStream, setPreparedStream] = useState<{ id: string; url: string } | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [playbackError, setPlaybackError] = useState("");
  const preparationSequence = useRef(0);
  const [disabledVodViews, setDisabledVodViews] = useState<string[]>([]);
  const [vodPreferencesError, setVodPreferencesError] = useState("");
  useEffect(() => {
    const read = () => {
      try {
        const raw = localStorage.getItem("m3ua:vod-source-views:v1");
        const value: unknown = raw ? JSON.parse(raw) : [];
        if (!Array.isArray(value) || value.some(item => typeof item !== "string")) throw new Error("Preferencias inválidas.");
        setDisabledVodViews(value);
        setVodPreferencesError("");
      } catch { setVodPreferencesError("No se pudieron leer las preferencias de fuentes originales."); }
    };
    read();
    const sync = (event: StorageEvent) => { if (event.key === "m3ua:vod-source-views:v1" || event.key === null) read(); };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);
  const changeVodView = (key: string, enabled: boolean) => {
    try {
      const raw = localStorage.getItem("m3ua:vod-source-views:v1");
      const saved: unknown = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(saved) || saved.some(item => typeof item !== "string")) throw new Error("Preferencias inválidas.");
      const next = enabled ? saved.filter(item => item !== key) : Array.from(new Set([...saved, key]));
      localStorage.setItem("m3ua:vod-source-views:v1", JSON.stringify(next));
      setDisabledVodViews(next);
      setVodPreferencesError("");
    } catch { setVodPreferencesError("No se pudieron guardar las preferencias de fuentes originales."); }
  };
  const localTv = useMemo(() => localTvChannels(jsonCatalog.catalog), [jsonCatalog.catalog]);
  const sourceTv = useMemo(() => sourceTvChannels(contentSources.sources), [contentSources.sources]);
  const sourceRadio = useMemo(() => sourceTvChannels(contentSources.sources, "radio"), [contentSources.sources]);
  const individualTv = useMemo(() => individualLiveChannels(individuals.records, "live_tv"), [individuals.records]);
  const individualRadio = useMemo(() => individualLiveChannels(individuals.records, "radio"), [individuals.records]);
  const localVod = useMemo(() => [...sourceVodEntries(contentSources.sources), ...individualVodEntries(individuals.records)], [contentSources.sources, individuals.records]);
  const displayedChannels = useMemo(() => section === "radio" ? [...sourceRadio.channels, ...individualRadio.channels].map(channel => ({ ...channel, directPlayback: true })) : [...channels, ...localTv.channels, ...sourceTv.channels, ...individualTv.channels], [section, channels, localTv.channels, sourceTv.channels, sourceRadio.channels, individualTv.channels, individualRadio.channels]);
  const displayedAvailability = useMemo(() => section === "radio" ? { ...sourceRadio.availability, ...individualRadio.availability } : { ...availability, ...localTv.availability, ...sourceTv.availability, ...individualTv.availability }, [section, availability, localTv.availability, sourceTv.availability, sourceRadio.availability, individualTv.availability, individualRadio.availability]);
  const [inspection, setInspection] = useState<SourceInspection | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [inspectionError, setInspectionError] = useState("");

  const inspectSource = async () => {
    setInspecting(true);
    setInspectionError("");
    try {
      const response = await fetch("/api/admin/sources/free-codecs", { method: "POST" });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || "No se pudo analizar la fuente.");
      setInspection(body);
    } catch (reason) {
      setInspectionError(reason instanceof Error ? reason.message : "No se pudo analizar la fuente.");
    } finally { setInspecting(false); }
  };

  useEffect(() => {
    setCurrentChannel(previous => {
      if (previous) {
        const channel = displayedChannels.find(item => item.alternatives.some(alternative => alternative.id === previous.id));
        const alternative = channel?.alternatives.find(item => item.id === previous.id);
        if (channel && alternative) return { ...channel, id: alternative.id, url: alternative.url };
        if (loading && !previous.localChannel) return previous;
      }
      return section === "radio" || loading ? null : channels[0] || null;
    });
  }, [channels, displayedChannels, loading, section]);
  const selectedChannels = useMemo(() => channels.filter(channel => selectedIds.has(channel.id)), [channels, selectedIds]);
  const toggleSelection = (id: string, selected: boolean) => {
    setSelectedIds(previous => {
      const next = new Set(previous);
      if (selected) next.add(id); else next.delete(id);
      return next;
    });
    setSelectionError("");
  };
  const selectChannel = (channel: CatalogChannel) => {
    const sequence = ++preparationSequence.current;
    setCurrentChannel(channel);
    setPreparedStream(null);
    setPlaybackError("");
    if (!channel.managedSource || channel.directPlayback) { setPreparing(false); return; }
    setPreparing(true);
    void prepareContentPlayback(channel.url).then(url => { if (sequence === preparationSequence.current) setPreparedStream({ id: channel.id, url }); })
      .catch(reason => { if (sequence === preparationSequence.current) setPlaybackError(reason instanceof Error ? reason.message : "No se pudo preparar la reproducción."); })
      .finally(() => { if (sequence === preparationSequence.current) setPreparing(false); });
  };

  return (
    <div className="app-shell" id="inicio">
      <header className="app-header">
        <a className="brand" href="#inicio" aria-label="M3UA, inicio" onClick={() => { setSection("home"); setSearch(""); }}>
          <span className="brand-mark" aria-hidden="true"><span /></span>
          <span className="brand-copy">
            <strong>M3UA<span>.</span></strong>
            <small>STREAMING PLAYER</small>
          </span>
        </a>
        <div className="header-actions">
          {section !== "settings" && <label className="search-placeholder">
            <Icon name="search" />
            <input type="search" placeholder={section === "tv" || section === "radio" ? "Buscar canales..." : "Buscar títulos..."} aria-label={section === "tv" || section === "radio" ? "Buscar canales" : "Buscar títulos"} value={search} onChange={event => setSearch(event.target.value)} />
          </label>}
          <button className="settings-button" type="button" aria-label="Configuración" title="Configuración" onClick={() => setSection("settings")}>
            <Icon name="settings" />
          </button>
        </div>
      </header>

      <div className="app-layout">
        <nav className="navigation" aria-label="Navegación principal">
          <p className="nav-label">EXPLORAR</p>
          {([
            ["home", "Inicio", "home"], ["tv", "TV en directo", "tv"], ["radio", "Radio", "tv"],
            ["movies", "Películas", "grid"], ["series", "Series", "grid"],
            ["favorites", "Favoritos", "heart"], ["history", "Historial", "list"],
          ] as const).map(([id, label, icon]) => (
            <button key={id} className={`nav-item ${section === id ? "nav-item-active" : ""}`} type="button"
              aria-current={section === id ? "page" : undefined} onClick={() => { setSection(id); setSearch(""); }}>
              <Icon name={icon} />{label}
            </button>
          ))}
          <div className="nav-note">
            <div className="nav-note-icon"><Icon name="tv" /></div>
            <strong>Tu espacio para ver más</strong>
            <p>Todos tus canales en un solo lugar.</p>
          </div>
        </nav>

        <main className="main-content" id="en-vivo">
          {section === "settings" ? <>
          <div className="page-heading">
            <div>
              <p className="eyebrow"><span /> TU BIBLIOTECA</p>
              <h1>Configuración<span>.</span></h1>
              <p>Acceso administrativo para el propietario.</p>
            </div>
          </div>
          <OwnerAccess>
          <ContentSourceSettings {...contentSources} />
          <IndividualCatalogSettings {...individuals} sources={contentSources.sources} updateSources={contentSources.update} />
          <section className="verification-panel" aria-labelledby="original-vod-title">
            <h2 id="original-vod-title">Fuentes de películas y series existentes</h2>
            <p>Elige dónde mostrar cada fuente. Las listas originales se conservan y comparten su actualización.</p>
            {vodPreferencesError && <p className="catalog-error" role="alert">{vodPreferencesError}</p>}
            <div className="sources-list sources-registry">
              {sourceRegistry.filter(source => source.scope === "vod" && source.enabledByDefault).map(source =>
                <div key={source.id}>
                  <strong>{source.name}</strong>{" "}
                  {(["movies", "series"] as const).map(destination => {
                    const key = `${source.name}:${destination}`;
                    return <label key={destination} className="source-toggle"><input type="checkbox" checked={!disabledVodViews.includes(key)}
                      onChange={event => changeVodView(key, event.target.checked)} /> {destination === "movies" ? "Películas" : "Series"}</label>;
                  })}
                </div>
              )}
            </div>
          </section>
          <details className="sources-details">
            <summary>Fuentes existentes y diagnóstico avanzado</summary>
          <section className="verification-panel tv-verification" aria-labelledby="verification-title">
            <div className="verification-top">
              <div>
                <p className="section-kicker">DISPONIBILIDAD DEL CATÁLOGO</p>
                <h2 id="verification-title">Comprobación de canales</h2>
                <p>El estado refleja las comprobaciones del servidor y la reproducción confirmada en este navegador.</p>
                <p>Las comprobaciones masivas examinan el enlace principal; las alternativas se comprueban individualmente.</p>
                <p>Los canales importados localmente no se envían a las comprobaciones del servidor.</p>
                <p>{mode === "persistent" ? "El trabajo continúa en el servidor; los estados observados también se guardan en este navegador." : mode === "local" ? "La comprobación necesita esta página abierta; los resultados observados se guardan en este navegador." : "Preparando la comprobación."}</p>
              </div>
              <div className="verification-actions">
                <button type="button" onClick={() => void checkAll(channels, true)} disabled={loading || checking || !channels.length || mode === "loading"}>
                  {checking ? "Comprobando..." : "Comprobar todos"}
                </button>
                <button type="button" onClick={() => {
                  if (!selectedChannels.length) { setSelectionError("Selecciona al menos un canal en el catálogo."); return; }
                  setSelectionError("");
                  void checkAll(selectedChannels);
                }} disabled={loading || checking || mode === "loading"}>Comprobar seleccionados</button>
                <button type="button" onClick={() => void load(true)} disabled={loading || refreshingSource !== null}>
                  {loading ? "Actualizando..." : "Actualizar listas"}
                </button>
              </div>
            </div>
            <div className="verification-progress">
              <span>{job ? `${job.processed} de ${job.total} comprobados` : "Sin trabajo iniciado"}</span>
              <span>{job?.total ? Math.round(job.processed / job.total * 100) : 0}%</span>
            </div>
            <progress value={job?.processed || 0} max={job?.total || 1} aria-label="Progreso de comprobación" />
            {job && <p className="catalog-notice">Estado: {job.status} · Errores: {job.errors} · Trabajo: {job.id}</p>}
            <p className="catalog-notice">Última actualización: {job?.updatedAt ? new Date(job.updatedAt).toLocaleString("es") : "ninguna"}</p>
            <details className="sources-details">
              <summary>Fuentes IPTV y radio</summary>
              <p>La selección y los resultados observados se guardan en este navegador; importar no comprueba la reproducción.</p>
              <div className="sources-list sources-registry">
                {tvSources.map(source => {
                  const state = sourceStates[source.id];
                  return <div key={source.id}>
                  <label>
                    <input type="checkbox" checked={sourceIds.includes(source.id)} onChange={event => changeSources(
                      event.target.checked ? tvSources.filter(item => sourceIds.includes(item.id) || item.id === source.id).map(item => item.id)
                        : sourceIds.filter(id => id !== source.id)
                    )} />
                    {source.name} · {source.kind.toUpperCase()} · {source.country || "Internacional"} · {source.category}
                  </label>
                  <p>{sourceIds.includes(source.id) ? "Habilitada" : "Deshabilitada"} · {state ? `${state.status === "ok" ? "Importada" : "Error"} · ${state.count} elementos · ${state.updatedAt ? `Actualizada ${new Date(state.updatedAt).toLocaleString("es")}` : "Sin actualización"}` : "Sin importar"}</p>
                  {state && <p>Último intento: {new Date(state.checkedAt).toLocaleString("es")}</p>}
                  {state?.error && <p className="catalog-error" role="status">{state.error}</p>}
                  {source.id !== "manual" && <div className="verification-actions"><button type="button" onClick={() => void refreshSource(source.id)} disabled={loading || refreshingSource !== null}>
                    {refreshingSource === source.id ? "Actualizando..." : "Actualizar fuente"}
                  </button></div>}
                  </div>;
                })}
              </div>
            </details>
            <details className="sources-details">
              <summary>Fuentes IPTV registradas — integración pendiente</summary>
              <p>Estas fuentes todavía no se importan al catálogo. La compatibilidad y las autorizaciones están pendientes de revisión.</p>
              <div className="sources-list sources-registry">
                {sourceRegistry.filter(source => source.scope !== "live" && !source.enabledByDefault).map(source => (
                  <div key={source.id}>
                    <strong>{source.name}</strong> · {source.kind.toUpperCase()} · {source.country || "País por determinar"} · {source.category}
                    {" · "}Deshabilitada · {source.compatibility} · Sin importación
                    {source.id === "free-codecs" && <>
                      <p className="verification-actions"><button type="button" onClick={() => void inspectSource()} disabled={inspecting}>
                        {inspecting ? "Analizando..." : "Analizar lista"}
                      </button></p>
                      {inspection && <p>Analizada {new Date(inspection.checkedAt).toLocaleString("es")}: {inspection.total} entradas válidas, {inspection.titled} con título, {inspection.withPoster} con portada y {inspection.duplicateUrls} URL duplicadas dentro de la lista. No se ha comprobado su reproducción ni se ha importado el catálogo. El resultado solo se conserva en esta página.</p>}
                      {inspectionError && <p className="catalog-error" role="alert">{inspectionError}</p>}
                    </>}
                  </div>
                ))}
              </div>
            </details>
            <JsonCatalogReview {...jsonCatalog} />
            {jsonCatalog.error && <p className="catalog-error" role="alert">{jsonCatalog.error}</p>}
            {warnings.map(warning => <p className="catalog-notice" key={warning} role="status">{warning}</p>)}
            {selectionError && <p className="catalog-notice" role="status">{selectionError}</p>}
            {error && <p className="catalog-error" role="alert">{error}</p>}
            {preferenceError && <p className="catalog-error" role="alert">{preferenceError}</p>}
            {availabilityError && <p className="catalog-error" role="alert">{availabilityError}</p>}
          </section>
          </details>
          </OwnerAccess>
          </> : section === "tv" || section === "radio" ? <>
          <div className="page-heading">
            <div><p className="eyebrow"><span /> TU CONTENIDO, A TU MANERA</p><h1>{section === "radio" ? "Radio" : "TV en vivo"}<span>.</span></h1><p>{section === "radio" ? "Descubre tus emisoras." : "Descubre y disfruta tus canales en un solo lugar."}</p></div>
            <div className="heading-tag"><span /> IPTV PLAYER</div>
          </div>
          <div className="content-grid">
            <section className="watch-section" aria-label="Reproductor">
              <div className="section-heading">
                <div>
                  <p className="section-kicker">CANAL SELECCIONADO</p>
                  <h2>{currentChannel?.name || "Cargando canal..."}</h2>
                </div>
                <span className="live-badge"><span /> EN VIVO</span>
              </div>
              {currentChannel && (!currentChannel.managedSource || currentChannel.directPlayback || preparedStream?.id === currentChannel.id) ? (
                <Player key={currentChannel.id} streamUrl={currentChannel.managedSource && !currentChannel.directPlayback ? preparedStream!.url : currentChannel.url} sourceType={playbackType({ url: currentChannel.url })}
                  inspectionUrl={currentChannel.localChannel ? undefined : `/api/media-info?${new URLSearchParams({ kind: "tv", id: currentChannel.id, sources: sourceIds.join(",") })}`}
                  onPlaybackStarted={() => {
                    const localChannel = currentChannel.localChannel;
                    if (localChannel && currentChannel.individualId) {
                      individuals.update(records => records.map(record => {
                        if (record.id !== currentChannel.individualId || !record.enabled) return record;
                        const updated = confirmJsonChannelPlayback({ version: 2, channels: [record], review: [], rejected: [] }, record.id, currentChannel.url, new Date().toISOString());
                        return { ...record, ...updated.channels[0] };
                      }));
                    } else if (localChannel && currentChannel.managedSource) {
                      const sourceId = currentChannel.managedSource.id;
                      contentSources.update(sources => sources.map(source => source.id !== sourceId ? source : {
                        ...source, records: source.records.map(record => {
                          if (record.channel.id !== localChannel.id || record.missing || !source.enabled) return record;
                          const updated = confirmJsonChannelPlayback({ version: 2, channels: [record.channel], review: [], rejected: [] }, localChannel.id, currentChannel.url, new Date().toISOString());
                          return { ...record, channel: updated.channels[0] };
                        }),
                      }));
                    } else if (localChannel) {
                      jsonCatalog.update(catalog => confirmJsonChannelPlayback(catalog, localChannel.id, currentChannel.url, new Date().toISOString()));
                    } else playbackStarted(currentChannel.id);
                  }} />
              ) : (
                <div className="player-placeholder" role="status">{playbackError || (preparing ? "Preparando reproducción..." : loading ? "Cargando canal..." : "Selecciona un canal para comenzar a ver.")}</div>
              )}
              <div className="player-caption">
                <div className="caption-icon"><Icon name="tv" /></div>
                <div>
                  <strong>{currentChannel?.name || "Tu próximo canal"}</strong>
                  <p>{currentChannel?.groupTitle || "Selecciona un canal para comenzar a ver"}</p>
                </div>
                <span className="caption-brand">M3UA <span>PLAYER</span></span>
              </div>
            </section>

            <ChannelList
              channels={displayedChannels}
              availability={displayedAvailability}
              onSelect={selectChannel}
              onCheck={channel => void checkOne(channel)}
              currentId={currentChannel?.id || ""}
              search={search}
              loading={section === "radio" ? false : loading}
              checking={checking}
              manualId={manualId}
              country={country}
              onCountryChange={setCountry}
              selectedIds={selectedIds}
              onToggleSelection={toggleSelection}
            />
          </div>
          </> : <VodSection search={search} view={section} localItems={localVod} disabledOriginalViews={disabledVodViews} />}

          <footer className="app-footer">
            <span><strong>M3UA<span>.</span></strong> Tu televisión, a tu manera.</span>
            <span>HECHO PARA DISFRUTAR</span>
          </footer>
        </main>
      </div>
    </div>
  );
}
