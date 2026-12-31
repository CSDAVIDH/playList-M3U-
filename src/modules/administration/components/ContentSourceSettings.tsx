'use client';

import { useState } from 'react';
import { createContentSource } from '../../catalog/contentSources';
import type { ContentDestination, ContentSource } from '../../catalog/contentSources';

type Props = {
  sources: ContentSource[];
  ready: boolean;
  busy: string | null;
  error: string;
  update: (operation: (sources: ContentSource[]) => ContentSource[]) => boolean;
  refresh: (source: ContentSource, file?: File) => Promise<void>;
};

const destinations: { value: ContentDestination; label: string }[] = [
  { value: 'live_tv', label: 'TV en vivo' }, { value: 'movies', label: 'Películas' }, { value: 'series', label: 'Series' }, { value: 'radio', label: 'Radio' },
];

export default function ContentSourceSettings({ sources, ready, busy, error, update, refresh }: Props) {
  const [formError, setFormError] = useState('');
  return <section className="verification-panel" aria-labelledby="content-sources-title">
    <div className="section-heading"><div><p className="section-kicker">TU BIBLIOTECA</p><h2 id="content-sources-title">Fuentes de contenido</h2></div></div>
    <p>Añade únicamente fuentes que tengas permiso para usar. Permanecen en este navegador y no se publican.</p>
    <form className="content-source-form" onSubmit={event => {
      event.preventDefault();
      const form = event.currentTarget;
      const values = new FormData(form);
      const destination = String(values.get('destination'));
      if (destination !== 'live_tv' && destination !== 'movies' && destination !== 'series' && destination !== 'radio') { setFormError('Elige un tipo de contenido.'); return; }
      try {
        const url = String(values.get('url') || '').trim();
        const source = createContentSource({
          name: String(values.get('name') || ''), url: url || null, destination,
          country: String(values.get('country') || '') || null, category: String(values.get('category') || '') || null,
        }, crypto.randomUUID());
        if (update(current => [...current, source])) {
          setFormError('');
          form.reset();
        }
      } catch (reason) { setFormError(reason instanceof Error ? reason.message : 'No se pudo añadir la fuente.'); }
    }}>
      <label>Nombre <input name="name" required maxLength={200} /></label>
      <label>Dirección de la lista <input name="url" type="url" placeholder="https://... (opcional si eliges un archivo)" /></label>
      <label>Contenido <select name="destination">{destinations.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}</select></label>
      <label>País (código opcional) <input name="country" maxLength={2} placeholder="ES" /></label>
      <label>Categoría (opcional) <input name="category" maxLength={200} /></label>
      <button type="submit" disabled={!ready}>Añadir fuente</button>
    </form>
    <p>Admite listas M3U y catálogos JSON compatibles de hasta 1 MiB. Los flujos HLS individuales no son listas de contenidos.</p>
    {formError && <p className="catalog-error" role="alert">{formError}</p>}
    {error && <p className="catalog-error" role="alert">{error}</p>}
    <div className="sources-list sources-registry">
      {sources.map(source => <details key={source.id}>
        <summary>{source.name} · {destinations.find(item => item.value === source.destination)?.label} · {source.enabled ? 'Habilitada' : 'Deshabilitada'}</summary>
        <p>{source.format ? `Lista ${source.format.toUpperCase()}` : 'Sin importar'} · {source.records.filter(item => !item.missing).length} registros · Última actualización: {source.updatedAt ? new Date(source.updatedAt).toLocaleString('es') : 'ninguna'}</p>
        {!!source.duplicates && <p className="catalog-notice" role="status">{source.duplicates} direcciones repetidas omitidas, sin sobrescribir registros.</p>}
        {source.error && <p className="catalog-error" role="alert">{source.error}</p>}
        <form className="content-source-form" onSubmit={event => {
          event.preventDefault();
          const values = new FormData(event.currentTarget);
          try {
            const edited = createContentSource({
              name: String(values.get('name') || ''), url: String(values.get('url') || '').trim() || null,
              destination: source.destination, country: String(values.get('country') || '') || null,
              category: String(values.get('category') || '') || null,
            }, source.id);
            update(current => current.map(item => item.id === source.id ? { ...item, name: edited.name, url: edited.url, country: edited.country, category: edited.category } : item));
            setFormError('');
          } catch (reason) { setFormError(reason instanceof Error ? reason.message : 'No se pudo editar la fuente.'); }
        }}>
          <label>Nombre <input name="name" defaultValue={source.name} required maxLength={200} /></label>
          <label>Dirección <input name="url" type="url" defaultValue={source.url || ''} /></label>
          <label>País <input name="country" defaultValue={source.country || ''} maxLength={2} /></label>
          <label>Categoría <input name="category" defaultValue={source.category || ''} maxLength={200} /></label>
          <button type="submit">Guardar cambios</button>
        </form>
        <div className="verification-actions">
          <button type="button" onClick={() => update(current => current.map(item => item.id === source.id ? { ...item, enabled: !item.enabled } : item))}>{source.enabled ? 'Deshabilitar' : 'Habilitar'}</button>
          {source.url && <button type="button" disabled={busy !== null} onClick={() => void refresh(source)}>{busy === source.id ? 'Actualizando...' : 'Actualizar lista'}</button>}
        </div>
        {!source.url && <label className="catalog-file-input">Seleccionar archivo M3U o JSON
          <input type="file" accept=".m3u,.m3u8,.json,audio/x-mpegurl,application/json" disabled={busy !== null} onChange={event => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            if (file) void refresh(source, file);
          }} />
        </label>}
        {source.mixed && source.records.some(item => item.contentType === null && !item.missing) && <details>
          <summary>Contenido pendiente de clasificación ({source.records.filter(item => item.contentType === null && !item.missing).length})</summary>
          <p>Elige dónde mostrar cada contenido. Su disponibilidad no cambia.</p>
          {source.records.filter(item => item.contentType === null && !item.missing).map(item => <div key={item.channel.id}>
            <p>{item.channel.name}</p>
            <div className="verification-actions">
              {(['movies', 'series'] as const).map(type => <button key={type} type="button" onClick={() => update(current => current.map(entry => entry.id === source.id ? {
                ...entry, records: entry.records.map(record => record.channel.id === item.channel.id ? { ...record, contentType: type } : record),
              } : entry))}>{type === 'movies' ? 'Película' : 'Serie'}</button>)}
            </div>
          </div>)}
        </details>}
        {source.records.some(item => item.missing) && <details>
          <summary>Registros que ya no están en la lista ({source.records.filter(item => item.missing).length})</summary>
          <p>Se conservan para revisión y no se muestran en el catálogo.</p>
          {source.records.filter(item => item.missing).map(item => <p key={item.channel.id}>{item.channel.name}
            <button type="button" onClick={() => update(current => current.map(entry => entry.id === source.id ? {
              ...entry, records: entry.records.map(record => record.channel.id === item.channel.id ? { ...record, missing: false } : record),
            } : entry))}>Conservar en catálogo</button>
          </p>)}
        </details>}
      </details>)}
    </div>
  </section>;
}
