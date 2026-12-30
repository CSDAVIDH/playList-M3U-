'use client';

import { useEffect, useMemo, useState } from 'react';
import type { CatalogChannel } from '../lib/catalog';
import type { Availability } from '../lib/availability';
import { tvSources } from '../lib/tvSources';

type Props = {
  channels: CatalogChannel[];
  availability: Record<string, Availability>;
  onSelect: (channel: CatalogChannel) => void;
  onCheck: (channel: CatalogChannel) => void;
  currentUrl: string;
  search: string;
  loading: boolean;
  checking: boolean;
  manualId: string | null;
  country: string;
  category: string;
  onCountryChange: (value: string) => void;
  onCategoryChange: (value: string) => void;
};

const countryNames = new Intl.DisplayNames(['es'], { type: 'region' });
const displayCountry = (code: string) => countryNames.of(code) || code;
const normalize = (value: string) => value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('es');

export default function ChannelList({ channels, availability, onSelect, onCheck, currentUrl, search, loading, checking, manualId, country, category, onCountryChange, onCategoryChange }: Props) {
  const [status, setStatus] = useState('active');
  const [limit, setLimit] = useState(100);
  const countries = useMemo(() => Array.from(new Set(['ES', 'BR', ...channels.flatMap(channel => channel.countries)]))
    .filter(code => /^[A-Z]{2}$/.test(code))
    .sort((a, b) => displayCountry(a).localeCompare(displayCountry(b), 'es')), [channels]);
  const categories = useMemo(() => Array.from(new Set(channels.flatMap(channel => channel.categories)))
    .sort((a, b) => a.localeCompare(b, 'es')), [channels]);
  const filtered = useMemo(() => channels.filter(channel => {
    const state = availability[channel.id]?.status || 'pending';
    return (!country || channel.countries.includes(country))
      && (!category || channel.categories.includes(category))
      && (status === 'all' || state === status)
      && normalize(channel.name).includes(normalize(search.trim()));
  }).sort((a, b) => a.name.localeCompare(b.name, 'es')), [channels, availability, country, category, status, search]);

  useEffect(() => setLimit(100), [country, category, status, search]);

  return (
    <section className="channel-panel" aria-labelledby="channels-title">
      <div className="channel-panel-heading">
        <div>
          <p className="section-kicker">EXPLORA EL CATÁLOGO</p>
          <h2 id="channels-title">Canales</h2>
        </div>
        <span className="channel-count" aria-label={`${filtered.length} canales mostrados`}>{filtered.length}</span>
      </div>
      <div className="catalog-filters">
        <label>Estado
          <select value={status} onChange={event => setStatus(event.target.value)}>
            <option value="active">Solo activos</option>
            <option value="inactive">Inactivos</option>
            <option value="unknown">Sin confirmar</option>
            <option value="pending">Pendientes</option>
            <option value="all">Todos</option>
          </select>
        </label>
        <label>País
          <select value={country} onChange={event => onCountryChange(event.target.value)}>
            <option value="">Todos los países</option>
            {countries.map(code => <option key={code} value={code}>{displayCountry(code)}</option>)}
          </select>
        </label>
        <label className="category-filter">Categoría
          <select value={category} onChange={event => onCategoryChange(event.target.value)}>
            <option value="">Todas las categorías</option>
            {categories.map(value => <option key={value} value={value}>{value}</option>)}
          </select>
        </label>
      </div>
      <div className="channel-panel-subheading">
        <span>Ordenados por nombre</span>
        <span>{filtered.length} RESULTADOS</span>
      </div>
      <div className="channel-list">
        <ul>
          {filtered.length === 0 && (
            <li className="channels-loading">
              {loading ? 'Cargando canales...' : checking && status === 'active' ? 'Buscando canales activos...' : 'No hay canales para estos filtros.'}
            </li>
          )}
          {filtered.slice(0, limit).map(channel => {
            const result = availability[channel.id];
            const label = result?.status === 'active' ? 'Activo' : result?.status === 'inactive' ? 'Inactivo' : result ? 'Sin confirmar' : 'Pendiente';
            return (
              <li key={channel.id} className="channel-row">
                <button
                  type="button"
                  className={`channel-item ${channel.url === currentUrl ? 'channel-item-active' : ''}`}
                  onClick={() => onSelect(channel)}
                  aria-pressed={channel.url === currentUrl}
                >
                  <span className="channel-logo">
                    {channel.tvgLogo ? <img src={channel.tvgLogo} alt="" loading="lazy" decoding="async" /> : <span aria-hidden="true">{channel.name.charAt(0).toUpperCase()}</span>}
                  </span>
                  <span className="channel-info">
                    <span className="channel-name">{channel.name}</span>
                    <span className="channel-group">{channel.groupTitle || 'Sin categoría'}</span>
                    <span className="channel-group">Origen: {channel.sourceIds.map(id => tvSources.find(source => source.id === id)?.name || id).join(', ') || 'No indicado'}</span>
                    <span className={`availability-label status-${result?.status || 'pending'}`} title={result ? `${result.detail} Comprobado: ${new Date(result.checkedAt).toLocaleString('es')}` : undefined}>{label}</span>
                  </span>
                </button>
                <button className="channel-recheck" type="button" onClick={() => onCheck(channel)} disabled={manualId !== null}
                  aria-label={`Volver a comprobar ${channel.name}`} title={result?.detail || 'Volver a comprobar'}>
                  {manualId === channel.id ? '...' : '↻'}
                </button>
              </li>
            );
          })}
        </ul>
        {limit < filtered.length && <button className="load-more" type="button" onClick={() => setLimit(previous => previous + 100)}>Mostrar más canales</button>}
      </div>
    </section>
  );
}
