# M3UA

Reproductor IPTV y VOD con Next.js. El catálogo de televisión combina la lista original con las listas públicas internacional, de España y de Brasil, además de RTP Bolivia en «Canales añadidos». Esta fuente puede activarse o desactivarse desde la interfaz. Cine y series usan un catálogo independiente.

## Configuración

Configura en el entorno local y en Vercel las variables `UPSTASH_REDIS_REST_URL` y `UPSTASH_REDIS_REST_TOKEN` de una base Redis de Upstash. No las incluyas en el código ni las expongas al navegador. Sin ellas se puede cargar el catálogo, pero no se pueden comprobar los canales.

Opcionalmente, `STREAM_CHECK_TIMEOUT_MS` configura el tiempo máximo total por canal, entre 2000 y 12000 ms (8000 ms por defecto). Inicia la aplicación con `npm run dev` y comprueba la compilación con `npm run build`.

### Fuente VOD y acceso

El administrador ha declarado tener autorización para la fuente [Cinema.m3u](https://gist.github.com/tricolorpaulista/aab8e2f3e7d146752ac81870f26f4722). La autorización se activa en el entorno local mediante `VOD_CINEMA_AUTHORIZED=true`; en Vercel debe configurarse también esa variable en el entorno del despliegue. Que la lista sea pública no implica derechos de distribución. La casilla de la interfaz permite activar o desactivar la fuente en la sesión.

El servidor descarga la [revisión RAW fijada](https://gist.githubusercontent.com/tricolorpaulista/aab8e2f3e7d146752ac81870f26f4722/raw/442c2f4086d8c6f5861080ea93a24544b05ffef0/Cinema.m3u) y comprueba su huella SHA-256 antes de sustituir el catálogo. Para cambiar de revisión deben actualizarse juntos la URL y la huella en `lib/vodCatalog.ts`. El catálogo se consulta de nuevo cada cinco minutos mientras la sección está abierta. Si falla la descarga, se muestra un aviso y se conserva la última versión disponible en esa instancia; al reiniciar una instancia sin caché no hay versión anterior que recuperar.

Inicio presenta selecciones del catálogo y acceso por categorías; las secciones de películas y series tienen búsqueda y filtros independientes. Las fichas de series permiten elegir temporada y navegar entre episodios numerados. Las cuadrículas y listas de episodios se muestran progresivamente; las portadas utilizan únicamente imágenes indicadas por los metadatos de la fuente.

Para habilitar VOD configura también, exclusivamente en el servidor:

- `VOD_CINEMA_AUTHORIZED=true`.
- `VOD_PROXY_SECRET`: 32 bytes aleatorios codificados en base64, por ejemplo generados con `openssl rand -base64 32`.
- `VOD_ACCESS_PASSWORD`: contraseña larga y aleatoria de al menos 24 caracteres, compartida solo con usuarios autorizados.

Redis debe estar configurado también para iniciar sesión VOD: limita globalmente los intentos de acceso. La contraseña se solicita en la interfaz; no se guarda en el navegador. La sesión usa una cookie `HttpOnly`, `SameSite=Strict`, de ocho horas y `Secure` en producción, por lo que el despliegue de producción requiere HTTPS. Las referencias HLS cifradas caducan a las seis horas. Cambiar solo la contraseña no invalida inmediatamente sesiones ya emitidas; rota también `VOD_PROXY_SECRET` para invalidar sesiones y referencias existentes. Usa la misma configuración secreta en todas las instancias y no la registres en logs.

Las URLs y parámetros privados de VOD permanecen en el servidor. El reproductor accede a manifiestos, segmentos, vídeos y carátulas mediante rutas autenticadas; el proxy valida los destinos y redirecciones y limita los tamaños de respuesta. La reproducción de TV conserva las URLs directas originales: no agregues credenciales privadas a fuentes de TV públicas.

El proxy VOD admite rangos individuales de hasta 3 MiB. Para MP4 grandes el servidor de origen debe admitir rangos; segmentos HLS mayores de 3 MiB o manifiestos de más de 512 KiB pueden fallar. Los manifiestos HLS con variables no son compatibles. El soporte real depende también de los códecs, formatos, licencias, restricciones geográficas y disponibilidad del origen. El tráfico pasa por el servidor y puede consumir ancho de banda, tiempo de ejecución y cuota de Vercel; configura límites de acceso y presupuesto adecuados. Cerrar sesión VOD no es una revocación individual del token emitido: para invalidarlo inmediatamente rota el secreto.

## Disponibilidad

El navegador solicita comprobaciones en lotes de dos; Upstash coordina un máximo de tres comprobaciones simultáneas entre instancias y guarda resultados con caducidad. La comprobación manual omite la caché. Se puede pausar, reanudar y detener una revisión mientras la sección sigue abierta; la cola y su progreso no se conservan al recargar la página ni al salir de VOD. Al iniciar otra revisión se reutilizan los resultados en caché salvo que se fuerce su comprobación. Sin Redis no se realizan comprobaciones ni se simula su persistencia. Los turnos caducan automáticamente si una instancia termina inesperadamente. Este límite controla las comprobaciones salientes, no es un sistema de autenticación ni una garantía de coste frente a tráfico abusivo; protege la aplicación con límites de acceso apropiados para tu despliegue.

Un canal se considera **activo** cuando el servidor puede leer una lista HLS y un segmento con una firma multimedia reconocible. Solo dos respuestas HTTP 410 del manifiesto inicial se consideran **inactivas**. Errores de conexión, tiempos agotados, restricciones geográficas, otros códigos HTTP, formatos no reconocidos y flujos cifrados se muestran como **sin confirmar**, no como inactivos. Las comprobaciones usan como máximo dos intentos y siguen hasta cuatro redirecciones.

Para evitar solicitudes a redes privadas, se admiten únicamente destinos públicos HTTP/HTTPS en los puertos 80 y 443; cada redirección y segmento se validan de nuevo. Otros puertos quedan sin confirmar. La verificación desde el servidor no garantiza la reproducción en el navegador: pueden afectar CORS, restricciones geográficas, códecs, caducidad del flujo o bloqueo de reproducción automática.

El catálogo muestra solo activos por defecto; los filtros permiten consultar también pendientes, inactivos y resultados sin confirmar. La comprobación de miles de canales puede tardar mucho tiempo. La selección inicial y el reproductor original se conservan; el canal seleccionado puede no aparecer en el filtro de activos mientras está pendiente.

Los duplicados se agrupan por URL o nombre normalizado, conservando el primer flujo y combinando países y categorías. Esto puede agrupar transmisiones alternativas del mismo nombre. Los países se infieren de los metadatos disponibles y de las listas regionales, por lo que algunos canales pueden quedar sin país.

En VOD se comprueba HLS del mismo modo y se examina una pequeña parte del archivo MP4, sin descargar la película completa. Una cabecera MP4 reconocible indica que el archivo parece accesible, no garantiza que el navegador pueda reproducirlo. Dos respuestas HTTP 410 de la URL inicial indican contenido retirado; errores de conexión, 403, tokens caducados y otros resultados ambiguos quedan **sin confirmar**. Por defecto se muestran los disponibles y los pendientes o sin confirmar, ocultando solo los confirmados como no disponibles.

Las películas y series se clasifican con los metadatos presentes; las categorías nuevas se conservan con el nombre original y, si falta información, se usa «Sin clasificar». Las series se agrupan únicamente por nombre original idéntico y solo se muestran números de temporada y episodio cuando son explícitos. Las entradas VOD duplicadas por URL se conservan una sola vez, manteniendo sus metadatos originales en el servidor; URLs distintas no se consideran duplicadas solo por compartir título. Las portadas ausentes o inaccesibles usan una imagen genérica.

## Favoritos e historial

Los favoritos de películas y series, el historial y el último punto de reproducción se guardan en el almacenamiento local del navegador, sin URLs multimedia. Son propios de ese navegador y dispositivo, no se sincronizan entre dispositivos y se borran al eliminar sus datos. Si el almacenamiento está bloqueado o lleno, la interfaz muestra un error. La continuación depende de que el vídeo tenga una duración conocida y permita buscar la posición guardada; un vídeo terminado vuelve a empezar. La navegación entre episodios usa únicamente numeraciones explícitas y omite los contenidos confirmados como retirados.

## Pruebas

Las pruebas usan el ejecutor integrado de Node y TypeScript ya incluido en el proyecto:

```sh
testdir=$(mktemp -d)
./node_modules/.bin/tsc tests/catalog.test.ts tests/vod.test.ts --module commonjs --target es2022 --skipLibCheck --outDir "$testdir"
node --test "$testdir/tests/catalog.test.js" "$testdir/tests/vod.test.js"
```
