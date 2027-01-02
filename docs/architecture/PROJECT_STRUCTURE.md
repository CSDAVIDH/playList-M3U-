# Estructura de M3UA

```text
app/                       Entradas de Next.js y ruta /api/catalog
src/
  frontend/                M3uaApp, hook useCatalog y estilos
  backend/                 Exclusivo del servidor: controlador del catálogo y lectura de las listas
  modules/
    catalog/               Conversión de registros y clasificación geográfica
    tv/                    Estados, países, lista de canales y reproductor
  shared/                  Tipos y lógica común
data/delivery/final/       Listas oficiales
scripts/                   Ejecución de pruebas y comprobación de arquitectura
tests/                     Pruebas
```

`npm run check:architecture` verifica que no haya ciclos ni dependencias entre cliente y backend.
