"use client";

import { useState } from "react";
import { acceptReviewChannel, channelConflicts, editJsonChannel, rejectReviewChannel, restoreRejectedChannel, reviewConflicts, stageJsonChannels, stageM3uChannels } from "../../catalog/jsonCatalog";
import type { JsonCatalog } from "../../catalog/jsonCatalog";

type Props = {
  catalog: JsonCatalog;
  setError: (message: string) => void;
  ready: boolean;
  writable: boolean;
  update: (operation: (current: JsonCatalog) => JsonCatalog) => void;
};

export default function JsonCatalogReview({ catalog, setError, ready, writable, update }: Props) {
  const [format, setFormat] = useState<"json" | "m3u">("json");
  const [sourceId, setSourceId] = useState("");

  return <details className="sources-details">
    <summary>Catálogo JSON local — revisión</summary>
    <p>Los canales aprobados y habilitados se muestran solo en la TV de este navegador. No se publican. No importes credenciales ni enlaces privados.</p>
    <p>Solo importa archivos de fuentes autorizadas. Cada entrada comienza pendiente y sin permisos de redistribución.</p>
    <label>Formato
      <select value={format} onChange={event => setFormat(event.target.value === "m3u" ? "m3u" : "json")}>
        <option value="json">JSON normalizado</option><option value="m3u">M3U autorizada</option>
      </select>
    </label>
    {format === "m3u" && <label>Identificador de la fuente autorizada
      <input value={sourceId} maxLength={200} onChange={event => setSourceId(event.target.value)} />
    </label>}
    <label>Seleccionar archivo {format.toUpperCase()}
      <input type="file" accept={format === "json" ? ".json,application/json" : ".m3u,.m3u8,audio/x-mpegurl"} disabled={!ready || !writable} onChange={event => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (!file) return;
        if (file.size > 1024 * 1024) { setError("El archivo supera 1 MiB."); return; }
        void file.text().then(raw => update(current => format === "json" ? stageJsonChannels(current, raw) : stageM3uChannels(current, raw, sourceId)))
          .catch(() => setError("No se pudo leer el archivo."));
      }} />
    </label>
    <p>En revisión: {catalog.review.length} · En catálogo local: {catalog.channels.length} · Rechazados: {catalog.rejected.length}</p>
    <div className="sources-list sources-registry">
      {catalog.review.map((channel, index) => {
        const conflicts = reviewConflicts(catalog, index);
        return <div key={`${index}:${channel.id}`}>
          <strong>{channel.name}</strong> · {channel.country || "Sin país"} · {channel.source.id} · Pendiente
          <p>Nombre original: {channel.originalName} · ID original: {channel.source.originalId || "ninguno"}</p>
          {conflicts.length > 0 && <p>Conflictos: {conflicts.map(conflict => `${conflict.name} (${conflict.reasons.join(", ")})`).join("; ")}</p>}
          <p>Permisos sin verificar. Aceptar conserva el canal solo en este navegador.</p>
          <div className="verification-actions"><button type="button" onClick={() => update(current => {
            if (JSON.stringify(current.review[index]) !== JSON.stringify(channel)) throw new Error("La revisión cambió en otra pestaña. Vuelve a seleccionar el canal.");
            return acceptReviewChannel(current, index);
          })}>
            Aceptar en catálogo local
          </button><button type="button" onClick={() => update(current => {
            if (JSON.stringify(current.review[index]) !== JSON.stringify(channel)) throw new Error("La revisión cambió en otra pestaña. Vuelve a seleccionar el canal.");
            return rejectReviewChannel(current, index);
          })}>Rechazar</button></div>
        </div>;
      })}
      {catalog.channels.map(channel => {
        const conflicts = channelConflicts(catalog, channel.id);
        const save = (values: { name: string; country: string | null; language: string | null; category: string | null; logo: string | null; enabled: boolean }) => update(current => {
          if (JSON.stringify(current.channels.find(item => item.id === channel.id)) !== JSON.stringify(channel)) throw new Error("El canal cambió en otra pestaña. Vuelve a abrir la ficha.");
          return editJsonChannel(current, channel.id, values, new Date().toISOString());
        });
        return <details key={channel.id}>
          <summary>{channel.name} · {channel.enabled ? "Habilitado" : "Deshabilitado"} · {channel.status === "active" ? "Activo" : channel.status === "inactive" ? "Inactivo" : "Pendiente"}</summary>
          <p>Nombre original: {channel.originalName} · Fuente: {channel.source.id} · ID original: {channel.source.originalId || "ninguno"}</p>
          <p>Última comprobación: {channel.lastChecked ? new Date(channel.lastChecked).toLocaleString("es") : "ninguna"}</p>
          <details><summary>URL y metadatos originales</summary>
            <p>{channel.streamUrl}</p>
            {Object.entries(channel.metadata).map(([key, value]) => <p key={key}>{key}: {value}</p>)}
          </details>
          {conflicts.length > 0 && <p>Conflictos y alternativas: {conflicts.map(conflict => `${conflict.name} (${conflict.reasons.join(", ")})`).join("; ")}</p>}
          <form onSubmit={event => {
            event.preventDefault();
            const values = new FormData(event.currentTarget);
            const field = (name: string) => String(values.get(name) || "").trim();
            save({ name: field("name"), country: field("country") || null, language: field("language") || null,
              category: field("category") || null, logo: field("logo") || null, enabled: channel.enabled });
          }}>
            <label>Nombre <input name="name" defaultValue={channel.name} required maxLength={2048} /></label>
            <label>País ISO <input name="country" defaultValue={channel.country || ""} maxLength={2} /></label>
            <label>Idioma <input name="language" defaultValue={channel.language || ""} maxLength={2048} /></label>
            <label>Categoría <input name="category" defaultValue={channel.category || ""} maxLength={2048} /></label>
            <label>Logotipo URL <input name="logo" type="url" defaultValue={channel.logo || ""} maxLength={8192} /></label>
            <div className="verification-actions"><button type="submit">Guardar ficha</button></div>
          </form>
          <div className="verification-actions"><button type="button" onClick={() => save({ name: channel.name, country: channel.country,
            language: channel.language, category: channel.category, logo: channel.logo, enabled: !channel.enabled })}>
            {channel.enabled ? "Deshabilitar" : "Habilitar"}
          </button></div>
          {channel.history.length > 0 && <details><summary>Historial de modificaciones</summary>
            {channel.history.map((entry, index) => <p key={`${entry.at}:${index}`}>{new Date(entry.at).toLocaleString("es")} · {entry.action === "edit" ? "Edición" : entry.action === "enable" ? "Habilitado" : "Deshabilitado"} · {entry.fields.join(", ")}</p>)}
          </details>}
        </details>;
      })}
      {catalog.rejected.map((channel, index) => <div key={`rejected:${index}:${channel.id}`}>
        <strong>{channel.name}</strong> · Rechazado · {channel.source.id} · ID original: {channel.source.originalId || "ninguno"}
        <div className="verification-actions"><button type="button" onClick={() => update(current => {
          if (JSON.stringify(current.rejected[index]) !== JSON.stringify(channel)) throw new Error("Los rechazados cambiaron en otra pestaña.");
          return restoreRejectedChannel(current, index);
        })}>Devolver a revisión</button></div>
      </div>)}
    </div>
  </details>;
}
