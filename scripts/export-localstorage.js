(() => {
  const label = prompt('Identificador de este navegador para el respaldo (sin datos sensibles):');
  if (label === null || !label.trim()) {
    console.error('Exportación cancelada: falta un identificador de navegador.');
    return;
  }
  const keys = [
    'm3ua:individual-content:v1',
    'm3ua:content-sources:v1',
    'm3ua:json-catalog:v1',
    'm3ua-tv-availability-v1',
    'm3ua-tv-sources',
    'm3ua:vod-library:v1',
    'm3ua:vod-favorites:v1',
    'm3ua:vod-source-views:v1',
  ];
  const entries = Object.fromEntries(keys.map(key => [key, localStorage.getItem(key)]));
  const archive = {
    format: 'm3ua-localstorage-backup',
    version: 1,
    exportedAt: new Date().toISOString(),
    origin: location.origin,
    browserLabel: label.trim(),
    userAgent: navigator.userAgent,
    entries,
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(archive, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `m3ua-localstorage-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  console.log('Respaldo preparado. Guárdalo de forma privada.');
})();
