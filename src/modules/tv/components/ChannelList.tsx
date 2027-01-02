'use client';

import { useEffect, useMemo, useState } from 'react';
import type { CatalogChannel } from '../../../shared/types/tvCatalog';
import type { TvAvailability, TvStatus } from '../tvAvailability';
import { countryFlag, countryName, geographicGroup, OTHER, UNIDENTIFIED } from '../tvCountries';

type Props = {
  channels: CatalogChannel[];
  onSelect: (channel: CatalogChannel) => void;
  currentId: string;
  search: string;
  loading: boolean;
  country: string;
  onCountryChange: (value: string) => void;
  availability: TvAvailability;
};

const normalize = (value: string) => value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('es');
const labels: Record<TvStatus, string> = { active: 'Activo', inactive: 'Inactivo', pending: 'Pendiente' };
const channelCategories = (channel: CatalogChannel) => channel.categories.length ? channel.categories : [channel.groupTitle || 'Sin categoría'];
const date = (value: string) => new Date(value).toLocaleString('es');

export default function ChannelList({ channels, onSelect, currentId, search, loading, country, onCountryChange, availability }: Props) {
  const [category, setCategory] = useState('');
  const [status, setStatus] = useState<'' | TvStatus>('');
  const [limit, setLimit] = useState(100);
  const categories = useMemo(() => [...new Set(channels.flatMap(channelCategories))].sort((a, b) => a.localeCompare(b, 'es')), [channels]);
  const geography = useMemo(() => {
    const groups = new Map(channels.map(channel => [channel.id, geographicGroup(channel.countryCode)]));
    const present = new Set(groups.values());
    const countries = [...present].filter(group => group !== OTHER && group !== UNIDENTIFIED)
      .sort((a, b) => countryName(a).localeCompare(countryName(b), 'es'));
    return { groups, present, countries };
  }, [channels]);
  const sorted = useMemo(() => [...channels].sort((a, b) => a.name.localeCompare(b.name, 'es')), [channels]);
  // Each counter applies every filter except its own, so it matches the result of choosing that option.
  const matching = useMemo(() => sorted.filter(channel => (!category || channelCategories(channel).includes(category))
    && normalize(channel.name).includes(normalize(search.trim()))), [sorted, category, search]);
  const statusMatching = useMemo(() => matching.filter(channel => !status || (availability[channel.id]?.status || 'pending') === status),
    [matching, status, availability]);
  const countryTotals = useMemo(() => statusMatching.reduce((totals, channel) => {
    const group = geography.groups.get(channel.id)!;
    return totals.set(group, (totals.get(group) || 0) + 1);
  }, new Map<string, number>()), [statusMatching, geography]);
  const counts = useMemo(() => matching.reduce<Record<TvStatus, number>>((result, channel) => {
    if (!country || geography.groups.get(channel.id) === country) result[availability[channel.id]?.status || 'pending']++;
    return result;
  }, { active: 0, inactive: 0, pending: 0 }), [matching, country, geography, availability]);
  const filtered = useMemo(() => statusMatching.filter(channel => !country || geography.groups.get(channel.id) === country),
    [statusMatching, country, geography]);

  useEffect(() => setLimit(100), [country, category, search, status]);
  useEffect(() => { if (!loading && category && !categories.includes(category)) setCategory(''); }, [loading, category, categories]);
  useEffect(() => {
    if (!loading && country && !geography.present.has(country)) onCountryChange('');
  }, [loading, country, geography, onCountryChange]);

  return (
    <section className="channel-panel" aria-labelledby="channels-title">
      <div className="channel-panel-heading">
        <div>
          <p className="section-kicker">EXPLORA EL CATÁLOGO</p>
          <h2 id="channels-title">Canales</h2>
        </div>
        <span className="channel-count" aria-label={`${filtered.length} canales mostrados`}>{filtered.length}</span>
      </div>
      <aside className="tv-status-legend" aria-label="Guía de estados de canales">
        <strong>Estado de canales</strong>
        <div>
          {(['active', 'inactive', 'pending'] as const).map(state => (
            <span key={state}><i className={`tv-status-dot tv-status-${state}`} aria-hidden="true" />{labels[state]}: {counts[state]}</span>
          ))}
        </div>
      </aside>
      <div className="catalog-filters">
        <label>Estado
          <select value={status} onChange={event => setStatus(event.target.value as '' | TvStatus)}>
            <option value="active">Solo activos</option>
            <option value="inactive">Inactivos</option>
            <option value="pending">Pendientes</option>
            <option value="">Todos</option>
          </select>
        </label>
        <label>Países
          <select value={country} onChange={event => onCountryChange(event.target.value)}>
            <option value="">Todos ({statusMatching.length})</option>
            <optgroup label="Latinoamérica">
              {geography.countries.map(code => <option key={code} value={code}>{countryFlag(code)} {countryName(code)} ({countryTotals.get(code) || 0})</option>)}
            </optgroup>
            <option value={OTHER}>Otros canales ({countryTotals.get(OTHER) || 0})</option>
            <option value={UNIDENTIFIED}>País no identificado ({countryTotals.get(UNIDENTIFIED) || 0})</option>
          </select>
        </label>
        <label>Categoría
          <select value={category} onChange={event => setCategory(event.target.value)}>
            <option value="">Todas</option>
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
              {loading ? 'Cargando canales...' : 'No hay canales para estos filtros.'}
            </li>
          )}
          {filtered.slice(0, limit).map(channel => {
            const result = availability[channel.id];
            const state = result?.status || 'pending';
            const label = labels[state];
            const lastCheck = result?.checkedAt ? date(result.checkedAt) : '';
            const details = result
              ? `${label}. ${result.detail}${lastCheck ? ` Última comprobación: ${lastCheck}.` : ''}${result.lastSuccessAt ? ` Última comprobación satisfactoria: ${date(result.lastSuccessAt)}.` : ''}${result.lastPlayedAt ? ` Última reproducción confirmada: ${date(result.lastPlayedAt)}.` : ''}${result.lastError ? ` Último error: ${result.lastError}.` : ''}`
              : 'Pendiente de comprobación.';
            return (
              <li key={channel.id} className="channel-row">
                <button
                  type="button"
                  className={`channel-item ${channel.id === currentId ? 'channel-item-active' : ''}`}
                  onClick={() => onSelect(channel)}
                  aria-pressed={channel.id === currentId}
                >
                  <span className="channel-logo">
                    {channel.tvgLogo
                      ? <img src={channel.tvgLogo} alt="" loading="lazy" decoding="async" />
                      : <span aria-hidden="true">{channel.name.charAt(0).toUpperCase()}</span>}
                  </span>
                  <span className="channel-info">
                    <span className="channel-name" title={details}><i className={`tv-status-dot tv-status-${state}`} aria-hidden="true" /><span>{channel.name}</span></span>
                    <span className="channel-group">{channel.groupTitle || 'Sin categoría'}</span>
                    <span className={`availability-label tv-label-${state}`} title={details}>{label}{lastCheck && ` · ${lastCheck}`}</span>
                  </span>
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
