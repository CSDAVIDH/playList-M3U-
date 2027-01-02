# M3UA

Aplicación gratuita para explorar y reproducir TV en directo, TV 24/7 y radio online. No tiene cuentas, base de datos ni variables de entorno.

## Uso

```sh
npm ci
npm run dev                  # http://localhost:3000
npm test
npx tsc --noEmit
npm run check:architecture
npm run build && npm start
```

## Catálogos

`/api/catalog` sirve exclusivamente `TV.json`, `TV_24_7.json` y `RADIO.json` de `data/delivery/final/`. Se leen sin modificarlos y deben incluirse en el repositorio que se despliega.

El país de cada registro se calcula al leerlo (`src/modules/catalog/geography.ts` y `stationCountries.ts`) sin deducirlo del idioma ni del servidor.

## Estados

Cada canal está Pendiente hasta que se reproduce; al reproducirse queda Activo. Los estados se guardan en `localStorage` de cada navegador (`m3ua-tv-availability-v1`). Los estados Inactivo guardados anteriormente se conservan, pero la aplicación ya no ejecuta comprobaciones que marquen canales como inactivos.

La estructura del código se describe en [docs/architecture/PROJECT_STRUCTURE.md](docs/architecture/PROJECT_STRUCTURE.md).
