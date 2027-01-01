'use client';

import { useEffect, useMemo, useState } from 'react';
import type { CatalogChannel } from '../../../shared/types/tvCatalog';
import type { TvAvailability, TvStatus } from '../tvAvailability';
import { countryFlag, countryGroup, countryName, VARIED } from '../tvCountries';

type Props = {
  channels: CatalogChannel[];
  onSelect: (channel: CatalogChannel) => void;
  currentId: string;
  search: string;
  loading: boolean;
  country: string;
  onCountryChange: (value: string) => void;
  selectedIds: Set<string>;
  onToggleSelection: (id: string, selected: boolean) => void;
  ownerSession: boolean;
  availability: TvAvailability;
  onCheck: (channel: CatalogChannel) => void;
  manualId: string | null;
};

const normalize = (value: string) => value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('es');
const selectedAlternative = (channel: CatalogChannel, currentId: string) => channel.alternatives.find(item => item.id === currentId) || channel.alternatives[0];
const channelCategories = (channel: CatalogChannel) => channel.categories.length ? channel.categories : [channel.groupTitle || 'Sin categoría'];

export default function ChannelList({ channels, onSelect, currentId, search, loading, country, onCountryChange, selectedIds, onToggleSelection, ownerSession, availability, onCheck, manualId }: Props) {
  const [category, setCategory] = useState('');
  const [status, setStatus] = useState<'' | TvStatus>('');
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
  const filtered = useMemo(() => sorted.filter(channel => {
    return (!country || geography.groups.get(channel.id) === country)
      && (!category || channelCategories(channel).includes(category))
      && (!ownerSession || !status || (availability[channel.id]?.status || 'pending') === status)
      && normalize(channel.name).includes(normalize(search.trim()));
  }), [sorted, country, category, geography, search, ownerSession, status, availability]);

  useEffect(() => setLimit(100), [country, category, search, status]);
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
      <div className="catalog-filters">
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
        {ownerSession && <label>Actividad
          <select value={status} onChange={event => setStatus(event.target.value as '' | TvStatus)}>
            <option value="">Todas</option><option value="active">active</option>
            <option value="inactive">inactive</option><option value="pending">pending</option>
          </select>
        </label>}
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
            const active = selectedAlternative(channel, currentId);
            const selectedChannel = { ...channel, id: active.id, url: active.url };
            return (
              <li key={channel.id} className={`channel-row ${channel.alternatives.length > 1 ? 'channel-row-alternatives' : ''}`}>
                {ownerSession && <input type="checkbox" checked={selectedIds.has(channel.id)} disabled={!!channel.localChannel}
                  onChange={event => onToggleSelection(channel.id, event.target.checked)}
                  aria-label={`Seleccionar ${channel.name} para comprobar`} title={channel.localChannel ? 'Los canales locales no se comprueban en el servidor.' : undefined} />}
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
                    <span className="channel-name"><span>{channel.name}</span></span>
                    <span className="channel-group">{channel.groupTitle || 'Sin categoría'}</span>
                  </span>
                </button>
                {ownerSession && <>
                  <span>{availability[channel.id]?.status || 'pending'}</span>
                  <button type="button" disabled={manualId !== null} onClick={() => onCheck(selectedChannel)}
                    aria-label={`Recargar ${channel.name}`}>↻</button>
                </>}
                {channel.alternatives.length > 1 && <select className="channel-alternatives" aria-label={`Enlace alternativo de ${channel.name}`} value={active.id} onChange={event => {
                  const alternative = channel.alternatives.find(item => item.id === event.target.value);
                  if (alternative) onSelect({ ...channel, id: alternative.id, url: alternative.url });
                }}>
                  {channel.alternatives.map((alternative, index) => <option key={alternative.id} value={alternative.id}>
                    {`Enlace ${index + 1}`}
                  </option>)}
                </select>}
              </li>
            );
          })}
        </ul>
        {limit < filtered.length && <button className="load-more" type="button" onClick={() => setLimit(previous => previous + 100)}>Mostrar más canales</button>}
      </div>
    </section>
  );
}
