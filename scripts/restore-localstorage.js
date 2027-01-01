(() => {
  const requiredKeys = [
    'm3ua:individual-content:v1',
    'm3ua:content-sources:v1',
    'm3ua:json-catalog:v1',
    'm3ua-tv-availability-v1',
    'm3ua-tv-sources',
  ];
  const optionalKeys = ['m3ua:vod-library:v1', 'm3ua:vod-favorites:v1', 'm3ua:vod-source-views:v1'];
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'application/json,.json';
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;
    let archive;
    try {
      if (file.size > 25 * 1024 * 1024) throw new Error();
      archive = JSON.parse(await file.text());
      if (!archive || archive.format !== 'm3ua-localstorage-backup' || archive.version !== 1 ||
          archive.origin !== location.origin || !archive.entries || typeof archive.entries !== 'object' ||
          Array.isArray(archive.entries)) throw new Error();
      for (const key of [...requiredKeys, ...optionalKeys.filter(key => Object.hasOwn(archive.entries, key))]) {
        const value = archive.entries[key];
        if (value !== null && typeof value !== 'string') throw new Error();
        if (value !== null) JSON.parse(value);
      }
    } catch {
      console.error('Respaldo inválido, demasiado grande o de otro origen; no se importó nada.');
      return;
    }

    const keys = [...requiredKeys, ...optionalKeys.filter(key => Object.hasOwn(archive.entries, key))];
    let candidates;
    try {
      candidates = keys.filter(key => archive.entries[key] !== null && localStorage.getItem(key) === null);
    } catch {
      console.error('No se puede leer localStorage; no se importó nada.');
      return;
    }
    const conflicts = keys.filter(key => archive.entries[key] !== null && !candidates.includes(key));
    if (!candidates.length) {
      console.error('No hay claves ausentes para importar; los datos existentes se conservan.');
      return;
    }
    if (!confirm(`Se importarán hasta ${candidates.length} claves ausentes. Se omitirán ${conflicts.length} claves existentes. ¿Continuar?`)) return;
    let restored = 0;
    try {
      for (const key of candidates) {
        if (localStorage.getItem(key) !== null) continue;
        localStorage.setItem(key, archive.entries[key]);
        restored++;
      }
      console.log(`Importación finalizada: ${restored} claves añadidas; las existentes no se sobrescribieron. Recarga la página.`);
    } catch {
      console.error(`Importación interrumpida: se añadieron ${restored} claves; las claves existentes no se sobrescribieron. Revisa la cuota y vuelve a comprobar el respaldo.`);
    }
  };
  input.click();
})();
