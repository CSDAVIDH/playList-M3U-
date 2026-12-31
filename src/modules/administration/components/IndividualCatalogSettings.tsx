'use client';

import { useState } from 'react';
import { createIndividual, detectIndividualFormat, importIndividuals, individualDuplicates, individualFile, individualTypes, individualUrlKey, parseIndividualRecord, readIndividualFile } from '../../catalog/individualCatalog';
import type { IndividualRecord, IndividualType } from '../../catalog/individualCatalog';
import type { ContentSource } from '../../catalog/contentSources';

type Props = {
  records: IndividualRecord[];
  ready: boolean;
  error: string;
  update: (operation: (records: IndividualRecord[]) => IndividualRecord[]) => boolean;
  sources: ContentSource[];
  updateSources: (operation: (sources: ContentSource[]) => ContentSource[]) => boolean;
};

const labels: Record<IndividualType, string> = { live_tv: 'TV', movies: 'Películas', series: 'Series', radio: 'Radio' };
const filenames: Record<IndividualType, string> = { live_tv: 'live-tv.json', movies: 'movies.json', series: 'series.json', radio: 'radio.json' };

function ContentForm({ records, update, existing, done, lockSource }: {
  records: IndividualRecord[];
  update: Props['update'];
  existing?: IndividualRecord;
  done?: () => void;
  lockSource?: boolean;
}) {
  const [type, setType] = useState<IndividualType>(existing?.type || 'live_tv');
  const [error, setError] = useState('');
  return <form className="content-source-form" onSubmit={event => {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const get = (name: string) => String(values.get(name) || '').trim();
    try {
      const metadata = { ...(existing?.metadata || {}) };
      const fields = type === 'movies' ? ['description', 'year'] : type === 'series' ? ['description', 'seriesName', 'season', 'episode']
        : type === 'radio' ? ['description', 'year', 'seriesName', 'season', 'episode'] : ['description'];
      for (const key of fields) {
        const value = get(key);
        if (value) metadata[key] = value; else delete metadata[key];
      }
      const data = {
        ...existing, id: existing?.id || crypto.randomUUID(), type, name: get('name') || (type === 'series' ? get('seriesName') : ''),
        originalName: existing?.originalName || get('name') || (type === 'series' ? get('seriesName') : ''),
        streamUrl: get('url'), logo: get('logo') || null, country: get('country') || null,
        category: get('category') || null, language: get('language') || null,
        epgId: type === 'movies' || type === 'series' ? existing?.epgId || null : get('epgId') || null,
        source: { id: lockSource && existing ? existing.source.id : get('source'), originalId: existing?.source.originalId || null }, metadata,
      };
      let record = existing ? parseIndividualRecord(data) : createIndividual(data);
      if (existing && existing.streamUrl !== record.streamUrl) {
        record = { ...record, status: 'pending', lastChecked: null, lastSuccessfulCheck: null, lastPlayedAt: null,
          consecutiveFailures: 0, consecutiveUnreachableChecks: 0, playbackVerified: false };
      }
      const checkDuplicates = !existing || existing.type === 'radio' || existing.streamUrl !== record.streamUrl;
      if (checkDuplicates && individualDuplicates(record, records).length) throw new Error('Ya existe un contenido con esta dirección. Consulta los duplicados antes de guardarlo.');
      if (update(current => {
        if (checkDuplicates && individualDuplicates(record, current).length) throw new Error('Ya existe un contenido con esta dirección.');
        return existing ? current.map(item => item.id === existing.id ? record : item) : [...current, record];
      })) {
        setError('');
        if (existing) done?.(); else form.reset();
      }
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'No se pudo guardar el contenido.'); }
  }}>
    <label>Tipo <select name="type" value={type} disabled={!!existing} onChange={event => setType(event.target.value as IndividualType)}>
      {individualTypes.map(value => <option key={value} value={value}>{labels[value]}</option>)}
    </select></label>
    <label>{type === 'series' ? 'Título del episodio (opcional)' : 'Nombre o título'} <input name="name" required={type !== 'series'} maxLength={200} defaultValue={existing?.name} /></label>
    <label>Dirección de reproducción <input name="url" type="url" required maxLength={3000} defaultValue={existing?.streamUrl} /></label>
    <label>Logo o portada (opcional) <input name="logo" type="url" maxLength={3000} defaultValue={existing?.logo || ''} /></label>
    <label>País (código opcional) <input name="country" maxLength={2} placeholder="BO" defaultValue={existing?.country || ''} /></label>
    <label>Categoría (opcional) <input name="category" maxLength={200} defaultValue={existing?.category || ''} /></label>
    <label>Idioma (opcional) <input name="language" maxLength={200} defaultValue={existing?.language || ''} /></label>
    <label>Fuente u origen <input name="source" required disabled={lockSource} maxLength={200} defaultValue={existing?.source.id || ''} /></label>
    {type === 'live_tv' && <label>Identificador EPG (opcional) <input name="epgId" maxLength={200} defaultValue={existing?.epgId || ''} /></label>}
    {type === 'movies' && <label>Año (opcional) <input name="year" type="number" min="0" max="2100" defaultValue={existing?.metadata.year || ''} /></label>}
    {type === 'series' && <>
      <label>Título de la serie <input name="seriesName" required maxLength={200} defaultValue={existing?.metadata.seriesName || (existing?.type === 'series' ? existing.metadata['pltv-subgroup'] || existing.name : '')} /></label>
      <label>Temporada (opcional) <input name="season" type="number" min="0" max="999" defaultValue={existing?.metadata.season || ''} /></label>
      <label>Número de episodio (opcional) <input name="episode" type="number" min="0" max="999" defaultValue={existing?.metadata.episode || ''} /></label>
    </>}
    <label>Descripción o sinopsis (opcional) <input name="description" maxLength={1000} defaultValue={existing?.metadata.description || ''} /></label>
    <button type="submit">{existing ? 'Guardar cambios' : 'Añadir contenido'}</button>
    {error && <p className="catalog-error" role="alert">{error}</p>}
  </form>;
}

export default function IndividualCatalogSettings({ records, ready, error, update, sources, updateSources }: Props) {
  const [notice, setNotice] = useState('');
  const [importError, setImportError] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const sourceRecords = sources.flatMap(source => source.records.filter(item => !source.mixed || item.contentType).map(item => ({
    record: { ...item.channel, type: item.contentType || source.destination, format: detectIndividualFormat(item.channel.streamUrl) },
    owner: source.id, sourceName: source.name, missing: item.missing, sourceEnabled: source.enabled,
  })));
  const allRecords = [...records, ...sourceRecords.map(item => item.record)];
  const urlIndex = new Map<string, IndividualRecord[]>();
  for (const record of allRecords) {
    const key = individualUrlKey(record.streamUrl);
    const group = urlIndex.get(key) || [];
    group.push(record);
    urlIndex.set(key, group);
  }
  const updateSourceRecords = (sourceId: string): Props['update'] => operation => updateSources(current => {
    if (!current.some(source => source.id === sourceId)) throw new Error('La fuente ya no existe.');
    return current.map(source => {
      if (source.id !== sourceId) return source;
      const before = source.records.filter(item => !source.mixed || item.contentType).map(item => ({ ...item.channel, type: item.contentType || source.destination, format: detectIndividualFormat(item.channel.streamUrl) }));
      const after = operation(before);
      if (after.length !== before.length || after.some(item => item.type !== before.find(previous => previous.id === item.id)?.type || item.source.id !== source.id)) throw new Error('No se pudieron guardar los cambios de la fuente.');
      return { ...source, records: source.records.map(item => {
        if (source.mixed && !item.contentType) return item;
        const replacement = after.find(record => record.id === item.channel.id);
        if (!replacement) throw new Error('El registro de la fuente ya no existe.');
        const { type, format, ...channel } = replacement;
        return { ...item, channel };
      }) };
    });
  });
  const exportFile = (type: IndividualType) => {
    const exportRecords = [...records, ...sourceRecords.map(({ record, missing, sourceEnabled }) => ({
      ...record, enabled: record.enabled && sourceEnabled && !missing,
    }))];
    const blob = new Blob([JSON.stringify(individualFile(type, exportRecords), null, 2) + '\n'], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filenames[type];
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return <>
    <section className="verification-panel" aria-labelledby="individual-title">
      <h2 id="individual-title">Contenido individual</h2>
      <p>Agrega contenidos que tengas permiso para usar. No se descargan al guardarlos.</p>
      {ready && <ContentForm records={allRecords} update={update} />}
      {error && <p className="catalog-error" role="alert">{error}</p>}
    </section>
    <section className="verification-panel" aria-labelledby="individual-catalogs-title">
      <h2 id="individual-catalogs-title">Catálogos</h2>
      <p>Se guardan en este navegador. Importar o exportar no publica el contenido.</p>
      <label className="catalog-file-input">Importar catálogo JSON <input type="file" accept=".json,application/json" disabled={!ready} onChange={event => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = '';
        if (!file) return;
        void (async () => {
          try {
            if (file.size > 5 * 1024 * 1024) throw new Error('El archivo supera 5 MiB.');
            const parsed = readIndividualFile(await file.text(), true);
            let duplicates = 0;
            let added = 0;
            if (update(current => {
              const result = importIndividuals([...current, ...sourceRecords.map(item => item.record)], parsed);
              duplicates = result.duplicates;
              added = result.records.length - current.length - sourceRecords.length;
              return [...current, ...result.records.slice(current.length + sourceRecords.length)];
            })) {
              setImportError('');
              setNotice(`Importados: ${added}. Duplicados conservados sin cambios: ${duplicates}.`);
            }
          } catch (reason) { setImportError(reason instanceof Error ? reason.message : 'No se pudo importar el catálogo.'); }
        })();
      }} /></label>
      {notice && <p role="status">{notice}</p>}
      {importError && <p className="catalog-error" role="alert">{importError}</p>}
      {individualTypes.map(type => <details className="sources-details" key={type}>
        <summary>{labels[type]} ({allRecords.filter(record => record.type === type).length})</summary>
        <div className="verification-actions"><button type="button" onClick={() => exportFile(type)}>Exportar {labels[type]}</button></div>
        {[...records.map(record => ({ record, owner: null, sourceName: record.source.id, missing: false, sourceEnabled: true })), ...sourceRecords].filter(item => item.record.type === type).map(({ record, owner, sourceName, missing, sourceEnabled }) => {
          const duplicates = (urlIndex.get(individualUrlKey(record.streamUrl)) || []).filter(item => item.id !== record.id);
          const rowId = `${owner || 'individual'}:${record.id}`;
          const updateRecord = owner ? updateSourceRecords(owner) : update;
          return <details key={rowId} className="sources-details">
            <summary>{record.name} · {record.enabled && sourceEnabled && !missing ? 'Habilitado' : 'Deshabilitado o en revisión'}</summary>
            <p>Origen: {sourceName} · Formato: {record.format} · Estado: {record.status}</p>
            {duplicates.length > 0 && <p className="catalog-notice">Posibles duplicados: {duplicates.map(item => item.name).join(', ')}</p>}
            <div className="verification-actions">
              <button type="button" onClick={() => setEditing(editing === rowId ? null : rowId)}>Editar</button>
              <button type="button" onClick={() => updateRecord(current => current.map(item => item.id === record.id ? { ...item, enabled: !item.enabled } : item))}>{record.enabled ? 'Deshabilitar' : 'Habilitar'}</button>
            </div>
            {editing === rowId && <ContentForm key={rowId} records={allRecords} existing={record} update={updateRecord} lockSource={!!owner} done={() => setEditing(null)} />}
          </details>;
        })}
      </details>)}
    </section>
  </>;
}
