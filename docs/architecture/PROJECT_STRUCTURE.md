# Estructura de M3UA

## Árbol

```text
app/
  layout.tsx, page.tsx                 Entradas de Next.js
  api/                                 Rutas HTTP existentes
    admin/session/
    admin/sources/free-codecs/
    admin/tv-jobs/                     y tv-jobs/retry/
    catalog/, check/, media-info/
    sources/import/, sources/playback/
    vod/catalog/, check/, media/, metadata/, poster/, session/
    worker/tv-check/                   y tv-check/failure/
src/
  frontend/
    M3uaApp.tsx                        Composición y navegación de la interfaz
    components/VodSection.tsx
    hooks/                             useCatalog, useContentSources,
                                       useIndividualCatalog, useJsonCatalog,
                                       useVerificationQueue, useVodCatalog,
                                       useVodLibrary
    styles/globals.css
  backend/                             Exclusivo del servidor: server-only
    auth/adminAuth.ts                  Código, sesiones y autorización
    controllers/                       Handlers HTTP, por ruta
      admin/session.ts
      admin/sources/free-codecs.ts
      admin/tv-jobs.ts, admin/tv-jobs/retry.ts
      catalog.ts, check.ts, media-info.ts
      sources/import.ts, sources/playback.ts
      vod/catalog.ts, check.ts, media.ts, metadata.ts, poster.ts, session.ts
      worker/tv-check.ts, worker/tv-check/failure.ts
    integrations/                      playlist, redis, remote, wikidata
    services/                          catalog, checkStream, checkVod,
                                       holdResponse, localLimits, readRequestBody,
                                       serverAvailability, sourceInspection,
                                       sourceRequest, tvJobs, vodCatalog,
                                       vodMedia, vodProxy
  modules/
    administration/components/         Acceso y gestión de catálogos y fuentes
    catalog/                           Importación, exportación, modelos,
                                       normalización, revisión y duplicados
    radio/channels.ts                  Proyección de emisoras al reproductor
    tv/                                Fuentes, países y disponibilidad
      components/                      Lista de canales y reproductor compartido
  shared/
    types/                             Contratos de TV, trabajos y metadatos
    availability.ts, playbackFormat.ts, requestCheck.ts,
    vodLibrary.ts, vodModel.ts         Lógica utilizada por varias capas
data/
  live-tv.json, radio.json, movies.json, series.json
public/
  iptvlegal.m3u, Nueva carpeta/iptvlegal.m3u
tests/
  catalog.test.ts, tvJobs.test.ts, vod.test.ts
scripts/
  run-tests.cjs, check-architecture.cjs, generate-admin-code-hash.cjs
docs/architecture/PROJECT_STRUCTURE.md
README.md, package.json, tsconfig.json, tailwind.config.js, postcss.config.js
```

## Mapa de la reorganización

| Ubicación anterior | Ubicación actual |
| --- | --- |
| `app/page.tsx` (interfaz) | `src/frontend/M3uaApp.tsx`; `app/page.tsx` permanece como entrada |
| `components/VodSection.tsx` | `src/frontend/components/VodSection.tsx` |
| `components/ChannelList.tsx`, `Player.tsx` | `src/modules/tv/components/` |
| `components/ContentSourceSettings.tsx`, `IndividualCatalogSettings.tsx`, `JsonCatalogReview.tsx`, `OwnerAccess.tsx` | `src/modules/administration/components/` |
| `styles/globals.css` | `src/frontend/styles/globals.css` |
| `lib/useCatalog.ts`, `useContentSources.ts`, `useIndividualCatalog.ts`, `useJsonCatalog.ts`, `useVerificationQueue.ts`, `useVodCatalog.ts`, `useVodLibrary.ts` | `src/frontend/hooks/` |
| `lib/adminAuth.ts` | `src/backend/auth/` |
| `lib/playlist.ts`, `redis.ts`, `remote.ts`, `wikidata.ts` | `src/backend/integrations/` |
| `lib/catalog.ts`, `checkStream.ts`, `checkVod.ts`, `holdResponse.ts`, `localLimits.ts`, `readRequestBody.ts`, `serverAvailability.ts`, `sourceInspection.ts`, `sourceRequest.ts`, `tvJobs.ts`, `vodCatalog.ts`, `vodMedia.ts`, `vodProxy.ts` | `src/backend/services/` |
| `lib/tvSources.ts`, `tvCountries.ts`, `tvAvailability.ts` | `src/modules/tv/` |
| `lib/contentSources.ts`, `individualCatalog.ts`, `jsonCatalog.ts`, `jsonChannel.ts`, `parseM3U.ts` | `src/modules/catalog/` |
| `lib/availability.ts`, `playbackFormat.ts`, `requestCheck.ts`, `vodLibrary.ts`, `vodModel.ts` | `src/shared/` |
| Handlers en `app/api/**/route.ts` | `src/backend/controllers/` con la misma jerarquía; las rutas originales permanecen |

Se añadieron `modules/radio/channels.ts`, los contratos de `shared/types/`, el
verificador arquitectónico y esta documentación. No se eliminó funcionalidad;
los archivos originales de código se retiraron de sus ubicaciones antiguas al
trasladarlos. Los JSON y las listas no se movieron ni modificaron.

Solo existe un App Router, `app/`. Los `route.ts` conservan las URLs y la
configuración estática de Next.js y exportan los handlers de `backend/controllers`.
Los controladores mantienen validación HTTP y delegan operaciones en servicios;
algunos conservan lógica de coordinación existente y no son repositorios.

## Capas y módulos

- **Frontend:** `app/page.tsx` monta `M3uaApp`; componentes y hooks manejan
  navegación, formularios, estado visual y las solicitudes HTTP. El layout de
  Next carga los estilos globales. La interfaz nunca es una autorización.
- **Backend:** controladores, autenticación, servicios e integraciones ejecutan
  operaciones de servidor. Cada archivo de `src/backend/` importa `server-only`:
  no debe importarse desde un componente cliente, tampoco para obtener tipos.
- **TV:** `modules/tv` reúne fuentes, clasificación por país, disponibilidad
  local, lista y reproductor. El catálogo descargado y los trabajos se procesan
  en `backend/services/catalog.ts` y `tvJobs.ts`; las descargas usan
  `backend/integrations/playlist.ts` y `remote.ts`.
- **Radio:** `modules/radio/channels.ts` combina emisoras procedentes de
  fuentes e individuales y utiliza el reproductor de TV. La validación,
  persistencia local, importación y exportación son comunes con `modules/catalog`;
  no existe un segundo repositorio ni se aprueban flujos automáticamente.
- **Administración:** la UI está en `modules/administration/components` y
  la verificación real en `backend/auth/adminAuth.ts` y los controladores de
  `backend/controllers/admin`. Los workers verifican firmas QStash.
- **Catálogos:** `modules/catalog` contiene modelos JSON, parser M3U,
  normalización, validación, detección de duplicados e importación/exportación
  local. Sus funciones puras se comparten donde se necesitan; la descarga
  remota y sus controles de seguridad permanecen en el servidor.
- **Compartido:** `shared/types` declara contratos utilizables sin importar
  implementaciones privadas. Los modelos y utilidades compartidos no leen
  secretos ni acceden a Redis.

## Flujo y persistencia

Una interacción en `M3uaApp` o un componente llama a un hook; este consulta una
URL `/api/...`. El `route.ts` correspondiente delega al controlador de servidor,
que valida la petición y, cuando corresponde, la sesión, antes de llamar a
servicios e integraciones. La respuesta vuelve al hook y se representa en la UI.
Los cambios y preferencias locales de catálogo pasan por los hooks y funciones
de `modules/catalog` y se guardan en `localStorage` del navegador.

Los cuatro JSON de `data/` son datos iniciales y las listas de `public/` son
archivos originales. No se modifican al importar o editar en la aplicación.
Los cambios de `localStorage` no se comparten entre navegadores y no constituyen
persistencia centralizada. Redis almacena sesiones, límites y, si QStash está
configurado, trabajos y resultados de comprobación; no es una base central de
catálogos. Las cachés de descarga pueden ser por instancia.

La autenticación usa el hash scrypt configurado, cookie HttpOnly/SameSite Strict
(Secure en producción), sesión de ocho horas en Redis, revocación y límite de
intentos. Las rutas administrativas comprueban la sesión en el servidor. La
configuración de variables y las instrucciones de generación están en el README.

## Convenciones para cambios

1. Añade la ruta pública en `app/` solo si hace falta una URL; conserva sus
   opciones estáticas de Next y delega en un controlador de `backend/controllers`.
2. Pon lógica de servidor y acceso a infraestructura en `backend`, con
   `import 'server-only'`; no importes esos archivos en el cliente.
3. Añade UI y hooks en `frontend` o bajo el módulo funcional existente. Pon
   reglas reutilizables sin secretos en el módulo que las posee; comparte tipos
   con `import type` desde `shared/types` cuando crucen la frontera.
4. El alias `@/` apunta a `src/` para entradas y composición de frontend.
   Dentro de servicios y pruebas se usan rutas relativas, compatibles con el
   compilador CommonJS del runner; no se crean barriles ni capas vacías.
5. Agrega pruebas en `tests/`, ejecuta `npm test`, `npx tsc --noEmit`,
   `npm run check:architecture` y `npm run build`. El verificador revisa
   marcadores de backend, ciclos de ejecución y dependencias de cliente hacia
   backend; Next.js también rechaza importaciones cliente de `server-only`.
6. Documenta el flujo y conserva las fuentes y datos originales. No añadas un
   módulo vacío, un proveedor o una persistencia nueva solo para seguir el árbol.
