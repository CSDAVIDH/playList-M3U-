"use client";

import { useEffect, useState } from "react";
import type { CatalogChannel } from "@/shared/types/tvCatalog";
import { playbackType } from "@/shared/playbackFormat";
import { useCatalog } from "./hooks/useCatalog";
import Player from "@/modules/tv/components/Player";
import ChannelList from "@/modules/tv/components/ChannelList";

type IconName = "tv" | "search";

const iconPaths: Record<IconName, string> = {
  tv: "M4 7h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2ZM8 3l4 4 4-4",
  search: "M21 21l-4.4-4.4M19 11a8 8 0 1 1-16 0 8 8 0 0 1 16 0Z",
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
  const [section, setSection] = useState<"tv" | "tv247" | "radio">("tv");
  const [country, setCountry] = useState("");
  const { channels, tv247Channels, radioChannels, availability, error, loading, availabilityError, playbackStarted } = useCatalog();
  const displayedChannels = section === "radio" ? radioChannels : section === "tv247" ? tv247Channels : channels;

  useEffect(() => {
    setCurrentChannel(previous => {
      if (previous) {
        const channel = displayedChannels.find(item => item.id === previous.id);
        if (channel) return channel;
        if (loading) return previous;
      }
      return section === "radio" || loading ? null : displayedChannels[0] || null;
    });
  }, [displayedChannels, loading, section]);

  return (
    <div className="app-shell" id="inicio">
      <header className="app-header">
        <a className="brand" href="#inicio" aria-label="M3UA, inicio" onClick={() => { setSection("tv"); setSearch(""); }}>
          <span className="brand-mark" aria-hidden="true"><span /></span>
          <span className="brand-copy">
            <strong>M3UA<span>.</span></strong>
            <small>STREAMING PLAYER</small>
          </span>
        </a>
        <div className="header-actions">
          <label className="search-placeholder">
            <Icon name="search" />
            <input type="search" placeholder="Buscar canales..." aria-label="Buscar canales" value={search} onChange={event => setSearch(event.target.value)} />
          </label>
        </div>
      </header>

      <div className="app-layout">
        <nav className="navigation" aria-label="Navegación principal">
          <p className="nav-label">EXPLORAR</p>
          {([["tv", "TV en directo"], ["tv247", "TV 24/7"], ["radio", "Radio"]] as const).map(([id, label]) => (
            <button key={id} className={`nav-item ${section === id ? "nav-item-active" : ""}`} type="button"
              aria-current={section === id ? "page" : undefined} onClick={() => { setSection(id); setSearch(""); }}>
              <Icon name="tv" />{label}
            </button>
          ))}
          <div className="nav-note">
            <div className="nav-note-icon"><Icon name="tv" /></div>
            <strong>Tu espacio para ver más</strong>
            <p>Todos tus canales en un solo lugar.</p>
          </div>
        </nav>

        <main className="main-content" id="en-vivo">
          <div className="page-heading">
            <div><p className="eyebrow"><span /> TU CONTENIDO, A TU MANERA</p><h1>{section === "radio" ? "Radio" : section === "tv247" ? "TV 24/7" : "TV en vivo"}<span>.</span></h1><p>{section === "radio" ? "Descubre tus emisoras." : "Descubre y disfruta tus canales en un solo lugar."}</p></div>
            <div className="heading-tag"><span /> IPTV PLAYER</div>
          </div>
          {error && <p className="catalog-error" role="alert">{error}</p>}
          {availabilityError && <p className="catalog-error" role="alert">{availabilityError}</p>}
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
                <Player key={currentChannel.id} channelId={currentChannel.id} streamUrl={currentChannel.url} sourceType={playbackType({ url: currentChannel.url })}
                  onPlaybackStarted={() => playbackStarted(currentChannel.id)} />
              ) : (
                <div className="player-placeholder" role="status">{loading ? "Cargando canal..." : "Selecciona un canal para comenzar a ver."}</div>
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
              onSelect={setCurrentChannel}
              currentId={currentChannel?.id || ""}
              search={search}
              loading={loading}
              country={country}
              onCountryChange={setCountry}
              availability={availability}
            />
          </div>

          <footer className="app-footer">
            <a className="footer-credit" href="https://cvportafolio-dusky.vercel.app/pt" target="_blank" rel="noopener noreferrer">
              <img src="/dc-techdex-logo.webp" alt="Logo de DC TechDex" width={57} height={38} />
              <span>DHCS.dev</span>
            </a>
            <span className="footer-tagline">HECHO PARA DISFRUTAR</span>
          </footer>
        </main>
      </div>
    </div>
  );
}
