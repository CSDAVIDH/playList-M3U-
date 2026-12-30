"use client";

import { useEffect, useMemo, useState } from "react";
import type { Channel } from "../lib/parseM3U";
import { useCatalog } from "../lib/useCatalog";
import Player from "../components/Player";
import ChannelList from "../components/ChannelList";
import VodSection from "../components/VodSection";
import type { VodView } from "../components/VodSection";
import { tvSources } from "../lib/tvSources";

type IconName = "home" | "tv" | "heart" | "grid" | "list" | "search" | "settings";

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
  const [currentChannel, setCurrentChannel] = useState<Channel | null>(null);
  const [search, setSearch] = useState("");
  const [section, setSection] = useState<"tv" | VodView>("tv");
  const [country, setCountry] = useState("");
  const [category, setCategory] = useState("");
  const { channels, availability, warnings, error, loading, checking, paused, completed, total, pause, resume, stop, manualId, load, checkAll, checkOne, sourceIds, changeSources } = useCatalog();

  useEffect(() => {
    if (!loading) setCurrentChannel(previous => previous && channels.some(channel => channel.url === previous.url) ? previous : channels[0] || null);
  }, [channels, loading]);
  const counts = useMemo(() => channels.reduce((result, channel) => {
    const state = availability[channel.id]?.status;
    if (state) {
      result.checked++;
      result[state]++;
    }
    return result;
  }, { checked: 0, active: 0, inactive: 0, unknown: 0 }), [channels, availability]);
  const selectedChannels = useMemo(() => channels.filter(channel =>
    (!country || channel.countries.includes(country)) && (!category || channel.categories.includes(category))
  ), [channels, country, category]);
  const failedChannels = useMemo(() => channels.filter(channel => {
    const state = availability[channel.id]?.status;
    return state === "inactive" || state === "unknown";
  }), [channels, availability]);
  const lastChecked = useMemo(() => Object.values(availability).reduce((latest, item) => item.checkedAt > latest ? item.checkedAt : latest, ""), [availability]);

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
          <label className="search-placeholder">
            <Icon name="search" />
            <input type="search" placeholder={section === "tv" ? "Buscar canales..." : "Buscar títulos..."} aria-label={section === "tv" ? "Buscar canales" : "Buscar títulos"} value={search} onChange={event => setSearch(event.target.value)} />
          </label>
          <button className="settings-button" type="button" disabled aria-label="Configuración, próximamente" title="Configuración próximamente">
            <Icon name="settings" />
          </button>
        </div>
      </header>

      <div className="app-layout">
        <nav className="navigation" aria-label="Navegación principal">
          <p className="nav-label">EXPLORAR</p>
          {([
            ["home", "Inicio", "home"], ["tv", "TV en directo", "tv"],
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
          {section === "tv" ? <>
          <div className="page-heading">
            <div>
              <p className="eyebrow"><span /> TU TELEVISIÓN, A TU MANERA</p>
              <h1>TV en vivo<span>.</span></h1>
              <p>Descubre y disfruta tus canales en un solo lugar.</p>
            </div>
            <div className="heading-tag"><span /> IPTV PLAYER</div>
          </div>

          <section className="verification-panel" aria-labelledby="verification-title">
            <div className="verification-top">
              <div>
                <p className="section-kicker">DISPONIBILIDAD DEL CATÁLOGO</p>
                <h2 id="verification-title">Comprobación de canales</h2>
                <p>Los resultados indican lo observado desde el servidor; la reproducción puede variar según tu conexión.</p>
              </div>
              <div className="verification-actions">
                <button type="button" onClick={() => void checkAll(channels, true)} disabled={loading || checking || !channels.length}>
                  {checking ? "Comprobando..." : "Comprobar todos"}
                </button>
                <button type="button" onClick={() => checkAll(selectedChannels, true)} disabled={loading || checking || !selectedChannels.length}>Comprobar selección</button>
                <button type="button" onClick={() => checkAll(failedChannels, true)} disabled={loading || checking || !failedChannels.length}>Repetir fallidos</button>
                <button type="button" onClick={pause} disabled={!checking}>Pausar</button>
                <button type="button" onClick={() => void resume()} disabled={!paused}>Reanudar</button>
                <button type="button" onClick={stop} disabled={!checking && !paused}>Detener</button>
                <button type="button" onClick={() => void load(true)} disabled={loading}>
                  {loading ? "Actualizando..." : "Actualizar listas"}
                </button>
              </div>
            </div>
            <div className="verification-progress">
              <span>{checking || paused ? `${completed} de ${total} procesados en esta revisión${paused ? " (pausada)" : ""}` : `${counts.checked} de ${channels.length} comprobados`}</span>
              <span>{checking || paused ? Math.round(completed / total * 100) : channels.length ? Math.round(counts.checked / channels.length * 100) : 0}%</span>
            </div>
            <progress value={checking || paused ? completed : counts.checked} max={(checking || paused ? total : channels.length) || 1} aria-label="Progreso de comprobación" />
            <p className="catalog-notice">País: {country || "Todos"} · Categoría: {category || "Todas"} · Última comprobación: {lastChecked ? new Date(lastChecked).toLocaleString("es") : "ninguna"}</p>
            <div className="verification-counts">
              <span><i className="dot-active" />{counts.active} activos</span>
              <span><i className="dot-inactive" />{counts.inactive} inactivos</span>
              <span><i className="dot-unknown" />{counts.unknown} sin confirmar</span>
            </div>
            <details className="sources-details">
              <summary>Fuentes de televisión</summary>
              <div className="sources-list">
                {tvSources.map(source => (
                  <label key={source.id}>
                    <input type="checkbox" checked={sourceIds.includes(source.id)} onChange={event => changeSources(
                      event.target.checked ? tvSources.filter(item => sourceIds.includes(item.id) || item.id === source.id).map(item => item.id)
                        : sourceIds.filter(id => id !== source.id)
                    )} />
                    {source.name}
                  </label>
                ))}
              </div>
            </details>
            {warnings.map(warning => <p className="catalog-notice" key={warning} role="status">{warning}</p>)}
            {error && <p className="catalog-error" role="alert">{error}</p>}
          </section>

          <div className="content-grid">
            <section className="watch-section" aria-label="Reproductor">
              <div className="section-heading">
                <div>
                  <p className="section-kicker">CANAL SELECCIONADO</p>
                  <h2>{currentChannel?.name || "Cargando canal..."}</h2>
                </div>
                <span className="live-badge"><span /> EN VIVO</span>
              </div>
              {currentChannel ? (
                <Player streamUrl={currentChannel.url} />
              ) : (
                <div className="player-placeholder" role="status">Cargando canal...</div>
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
              channels={channels}
              availability={availability}
              onSelect={setCurrentChannel}
              onCheck={channel => void checkOne(channel)}
              currentUrl={currentChannel?.url || ""}
              search={search}
              loading={loading}
              checking={checking}
              manualId={manualId}
              country={country}
              category={category}
              onCountryChange={setCountry}
              onCategoryChange={setCategory}
            />
          </div>
          </> : <VodSection search={search} view={section} />}

          <footer className="app-footer">
            <span><strong>M3UA<span>.</span></strong> Tu televisión, a tu manera.</span>
            <span>HECHO PARA DISFRUTAR</span>
          </footer>
        </main>
      </div>
    </div>
  );
}
