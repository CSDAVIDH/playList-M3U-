'use client';

import { useEffect, useMemo, useState } from 'react';
import type { CatalogChannel } from '../../../shared/types/tvCatalog';
import { tvSources } from '../tvSources';
import type { TvAvailability, TvStatus } from '../tvAvailability';
import { countryFlag, countryGroup, countryName, VARIED } from '../tvCountries';

type Props = {
  channels: CatalogChannel[];
  availability: TvAvailability;
  onSelect: (channel: CatalogChannel) => void;
  onCheck: (channel: CatalogChannel) => void;
  currentId: string;
  search: string;
  loading: boolean;
  checking: boolean;
  manualId: string | null;
  country: string;
  onCountryChange: (value: string) => void;
  selectedIds: Set<string>;
  onToggleSelection: (id: string, selected: boolean) => void;
};

const normalize = (value: string) => value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('es');
const labels: Record<TvStatus, string> = { active: 'Activo', inactive: 'Inactivo', pending: 'Pendiente' };
const selectedAlternative = (channel: CatalogChannel, currentId: string) => channel.alternatives.find(item => item.id === currentId) || channel.alternatives[0];
const channelCategories = (channel: CatalogChannel) => channel.categories.length ? channel.categories : [channel.groupTitle || 'Sin categoría'];

export default function ChannelList({ channels, availability, onSelect, onCheck, currentId, search, loading, checking, manualId, country, onCountryChange, selectedIds, onToggleSelection }: Props) {
  const [status, setStatus] = useState('all');
  const [category, setCategory] = useState('');
  const [limit, setLimit] = useState(100);
  const categories = useMemo(() => [...new Set(channels.flatMap(channelCategories))].sort((a, b) => a.localeCompare(b, 'es')), [channels]);
  const geography = useMemo(() => {
    const groups = new Map<string, string>();
    const totals = new Map<string, number>();
    for (const channel of channels) {
      const group = countryGroup(channel);
      groups.set(channel.id, group);
      totals.set(group, (totals.get(group) || 0) + 1);
    }
    const countries = [...totals.keys()].filter(code => code !== VARIED)
      .sort((a, b) => countryName(a).localeCompare(countryName(b), 'es'));
    return { groups, totals, countries };
  }, [channels]);
  const sorted = useMemo(() => [...channels].sort((a, b) => a.name.localeCompare(b.name, 'es')), [channels]);
  const counts = useMemo(() => channels.reduce<Record<TvStatus, number>>((result, channel) => {
    const active = selectedAlternative(channel, currentId);
    result[availability[active.id]?.status || 'pending']++;
    return result;
  }, { active: 0, inactive: 0, pending: 0 }), [channels, availability, currentId]);
  const filtered = useMemo(() => sorted.filter(channel => {
    const active = selectedAlternative(channel, currentId);
    const state = availability[active.id]?.status || 'pending';
    return (!country || geography.groups.get(channel.id) === country)
      && (!category || channelCategories(channel).includes(category))
      && (status === 'all' || state === status)
      && normalize(channel.name).includes(normalize(search.trim()));
  }), [sorted, availability, country, category, geography, status, search, currentId]);

  useEffect(() => setLimit(100), [country, category, status, search]);
  useEffect(() => { if (!loading && category && !categories.includes(category)) setCategory(''); }, [loading, category, categories]);
  useEffect(() => {
    if (!loading && country && country !== VARIED && !geography.totals.has(country)) onCountryChange('');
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
          <select value={status} onChange={event => setStatus(event.target.value)}>
            <option value="active">Solo activos</option>
            <option value="inactive">Inactivos</option>
            <option value="pending">Pendientes</option>
            <option value="all">Todos</option>
          </select>
        </label>
        <label>Países
          <select value={country} onChange={event => onCountryChange(event.target.value)}>
            <option value="">Todos ({channels.length})</option>
            <optgroup label="Países">
              {geography.countries.map(code => <option key={code} value={code}>{countryFlag(code)} {countryName(code)} ({geography.totals.get(code)})</option>)}
            </optgroup>
            <option value={VARIED}>Variados / Sin país identificado ({geography.totals.get(VARIED) || 0})</option>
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
              {loading ? 'Cargando canales...' : checking && status === 'active' ? 'Buscando canales activos...' : 'No hay canales para estos filtros.'}
            </li>
          )}
          {filtered.slice(0, limit).map(channel => {
            const active = selectedAlternative(channel, currentId);
            const selectedChannel = { ...channel, id: active.id, url: active.url };
            const result = availability[active.id];
            const state = result?.status || 'pending';
            const label = labels[state];
            const lastCheck = result?.checkedAt ? new Date(result.checkedAt).toLocaleString('es') : '';
            const details = result
              ? `${label}. ${result.detail}${lastCheck ? ` Última comprobación: ${lastCheck}.` : ''}${result.lastSuccessAt ? ` Última comprobación satisfactoria: ${new Date(result.lastSuccessAt).toLocaleString('es')}.` : ''}${result.lastPlayedAt ? ` Última reproducción confirmada: ${new Date(result.lastPlayedAt).toLocaleString('es')}.` : ''} Comprobaciones consecutivas sin éxito: ${result.consecutiveFailures ?? 'sin datos'}.${result.lastError ? ` Último error: ${result.lastError}.` : ''}${result.durationMs !== undefined ? ` Duración: ${result.durationMs} ms.` : ''}`
              : 'Pendiente de comprobación.';
            return (
              <li key={channel.id} className={`channel-row ${channel.alternatives.length > 1 ? 'channel-row-alternatives' : ''}`}>
                <input type="checkbox" checked={selectedIds.has(channel.id)} disabled={!!channel.localChannel}
                  onChange={event => onToggleSelection(channel.id, event.target.checked)}
                  aria-label={`Seleccionar ${channel.name} para comprobar`} title={channel.localChannel ? 'Los canales locales no se comprueban en el servidor.' : undefined} />
                <button
                  type="button"
                  className={`channel-item ${channel.alternatives.some(item => item.id === currentId) ? 'channel-item-active' : ''}`}
                  onClick={() => onSelect(selectedChannel)}
                  aria-pressed={channel.alternatives.some(item => item.id === currentId)}
                >
                  <span className="channel-logo">
                    {channel.tvgLogo && (!channel.localChannel || (active.id === currentId && channel.tvgLogo !== channel.url))
                      ? <img src={channel.tvgLogo} alt="" loading="lazy" decoding="async" />
                      : <span aria-hidden="true">{channel.name.charAt(0).toUpperCase()}</span>}
                  </span>
                  <span className="channel-info">
                    <span className="channel-name" title={details}><i className={`tv-status-dot tv-status-${state}`} aria-hidden="true" /><span>{channel.name}</span></span>
                    <span className="channel-group">{channel.groupTitle || 'Sin categoría'}</span>
                    <span className="channel-group">Origen: {channel.managedSource ? `Fuente local · ${channel.managedSource.name}` : channel.localChannel ? `Importado local · ${channel.localChannel.source.id}` : channel.sourceIds.map(id => tvSources.find(source => source.id === id)?.name || id).join(', ') || 'No indicado'}</span>
                    <span className={`availability-label tv-label-${state}`} title={details}>{label}{lastCheck && ` · ${lastCheck}`}</span>
                  </span>
                </button>
                {channel.alternatives.length > 1 && <select className="channel-alternatives" aria-label={`Enlace alternativo de ${channel.name}`} value={active.id} onChange={event => {
                  const alternative = channel.alternatives.find(item => item.id === event.target.value);
                  if (alternative) onSelect({ ...channel, id: alternative.id, url: alternative.url });
                }}>
                  {channel.alternatives.map((alternative, index) => <option key={alternative.id} value={alternative.id}>
                    {`Enlace ${index + 1} · ${alternative.sourceIds.map(id => tvSources.find(source => source.id === id)?.name || id).join(', ')}`}
                  </option>)}
                </select>}
                <button className="channel-recheck" type="button" onClick={() => onCheck(selectedChannel)} disabled={manualId !== null || !!channel.localChannel}
                  aria-label={`Volver a comprobar ${channel.name}`} title={channel.localChannel ? 'Los canales locales no se comprueban en el servidor.' : result?.detail || 'Volver a comprobar'}>
                  {manualId === active.id ? '...' : '↻'}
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
