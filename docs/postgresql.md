# PostgreSQL: infraestructura y preparación local

El esquema y las migraciones de preparación de las fases 4 y 5 están aplicados
únicamente al PostgreSQL local de M3UA.
Los catálogos locales de TV y radio se importaron a la base local; su lectura
administrativa utiliza PostgreSQL, mientras la lectura pública sigue usando
JSON. El módulo `src/backend/integrations/postgres.ts` es exclusivo del
servidor; no hay una ruta pública de diagnóstico.

## Migraciones locales

La migración `migrations/0001_relational_schema.sql` se identifica y verifica
por SHA-256 en `schema_migrations`. No debe editarse una vez aplicada: una
modificación requiere otra migración versionada. El ejecutor de esta fase
requiere el respaldo inicial privado
`~/.local/share/m3ua/backups/m3ua-pre-phase4-20261231.dump`, verifica su
checksum y lectura, comprueba el contenedor y compara su identidad con la
conexión TCP antes de ejecutar SQL. Rechaza Vercel, producción y otros destinos.
No admite conexiones a Neon. Conserva los errores sensibles fuera de los logs.

Las migraciones posteriores, también inmutables una vez aplicadas, son
`0002_catalog_roles` (roles, permisos y vistas), `0003_import_artifacts`
(bytes originales de staging) y `0004_evidence_locks` (bloqueos restringidos).
El ejecutor verifica sus checksums y también la lectura y el checksum del
respaldo privado `m3ua-pre-phase5-20261231.dump`.

Con el archivo privado de configuración local:

```sh
node --env-file="$HOME/.config/m3ua/postgres.env" scripts/migrate-postgres-local.cjs --verify-only
node --env-file="$HOME/.config/m3ua/postgres.env" scripts/migrate-postgres-local.cjs --apply
node --env-file="$HOME/.config/m3ua/postgres.env" scripts/migrate-postgres-local.cjs --test
node --env-file="$HOME/.config/m3ua/postgres.env" scripts/migrate-postgres-local.cjs --test-concurrency
node --env-file="$HOME/.config/m3ua/postgres.env" scripts/migrate-postgres-local.cjs --test-staging
```

`--verify-only` revierte cualquier creación y sus pruebas; si ya está
aplicada, comprueba el checksum y prueba el esquema existente. `--apply` aplica
atómicamente o no hace nada cuando ya existe la misma versión. `--test` usa
datos sintéticos revertidos. `--test-concurrency` verifica un bloqueo de URL
con rollback y ejecuta la secuencia estación-intento-revocación en un esquema
sintético aislado de la misma base, que crea y **elimina con todos sus datos**
al terminar. Esta eliminación requiere autorización explícita para cada
ejecución. `--test-staging` también crea y elimina un esquema sintético aislado;
requiere autorización para esa limpieza. Esta última prueba utiliza los
repositorios de preparación con conexiones y roles distintos.

Para URLs e identificadores, esta implementación usa SHA-256 para localizar
candidatos y compara las cadenas completas. Las operaciones de identidad
rechazan `REPEATABLE READ`; use `READ COMMITTED` o `SERIALIZABLE`, reintentando
fallos de serialización. Los procedimientos futuros deben aplicar el orden de
bloqueo del diseño y las reglas de reentrega; las restricciones de unicidad
por sí solas no implementan una respuesta idempotente.

El respaldo inicial estaba vacío de tablas de aplicación. Se leyó y se ensayó
su restauración en una transacción revertida contra ese estado vacío; esto no
demuestra recuperación de registros. No restaure ese respaldo sobre una base
con datos: una reversión futura requiere detener escrituras, respaldar los
datos actuales y acordar un destino de recuperación aislado. No se aplican
operaciones de borrado automáticamente.

## Roles y permisos de preparación

Los cuatro roles son `NOLOGIN`, sin miembros ni credenciales. El usuario local
`m3ua` existente sigue siendo superusuario y **no** es apropiado para la futura
aplicación. Las concesiones no sustituyen la autenticación actual ni conceden
acceso a visitantes por sí mismas. Antes de conectar nada se necesitan
credenciales aisladas, asignaciones mínimas y pruebas de extremo a extremo.
Las vistas filtran registros deshabilitados, pero las URLs habilitadas pueden
contener parámetros sensibles: no registrarlas en logs.

| Objeto | Propietario/migraciones | Administración | Público | Trabajos internos |
| --- | --- | --- | --- | --- |
| Todas las tablas, vistas y funciones | Propietario de esquema lógico; DDL | Sin DDL | Sin DDL | Sin DDL |
| `public_stations`, `public_streams`, `public_sources`, `public_station_sources`, `catalog_revisions` | Propietario | Lectura de tablas subyacentes | SELECT | Lectura de tablas subyacentes |
| `sources` | Propietario | SELECT, INSERT, UPDATE de configuración y habilitación | Solo vista | SELECT, INSERT, UPDATE de consulta |
| `stations` | Propietario | SELECT, INSERT y UPDATE de campos descriptivos/habilitación | Solo vista | SELECT e INSERT de campos permitidos |
| `station_streams` | Propietario | SELECT, INSERT y UPDATE de orden/habilitación | Solo vista | SELECT, INSERT |
| `stream_urls`, `station_country_tags`, `station_categories`, `station_identifiers`, `station_sources`, `entry_station_links`, `provenance_claims`, `station_stream_provenance` | Propietario | SELECT, INSERT | `station_sources`: solo vista | SELECT, INSERT |
| `station_stream_changes`, `admin_events`, `authorization_assessments` | Propietario | SELECT, INSERT | Sin acceso | SELECT |
| `source_snapshots`, `historical_batches`, `source_entries`, `url_fingerprints`, `audit_runs`, `audit_results`, `playback_attempts`, `playback_observations` | Propietario | SELECT | Sin acceso | SELECT, INSERT |
| `audit_work_items`, `work_outbox` | Propietario | SELECT | Sin acceso | SELECT, INSERT, UPDATE de campos operativos |
| `imports`, `import_attempts`, `import_records` | Propietario | SELECT | Sin acceso | SELECT, INSERT, UPDATE de campos operativos |
| `reconciliation_conflicts` | Propietario | SELECT | Sin acceso | SELECT, INSERT |
| `import_artifacts` | Propietario | SELECT | Sin acceso | SELECT, INSERT; sin UPDATE ni DELETE |
| `station_status_events` | Propietario | SELECT | Sin acceso | SELECT |
| `schema_migrations` | Propietario | Sin acceso | Sin acceso | Sin acceso |

No se concede DELETE a los roles operativos ni modificación de `stations.status`.
La inserción operativa de estaciones omite ese campo y utiliza `pending`.
La conservación futura de estados históricos no pendientes requiere un
procedimiento privilegiado y revisado, todavía no implementado; no debe
simularse mediante nuevas comprobaciones ni activaciones. Las funciones de
bloqueo restringidas son ejecutables por administración y trabajos internos,
no por el público. Los triggers con privilegios utilizan rutas de búsqueda
fijas; las consultas de repositorio califican explícitamente el esquema.

## Preparación de importación

`catalogReconciliation.ts` analiza TV o radio, identifica candidatos por ID,
procedencia, URL exacta (principal o alternativa) y nombre normalizado con
país y grupo, sin fusionar registros ni eliminar parámetros de URL. Detecta
colisiones de digest como conflictos, comparando también las cadenas. Conserva
el objeto original; el plan no valida licencias ni evidencia de reproducción.
La fuente ya debe existir. Una fuente mixta permite importar cada catálogo,
pero aún no hay descarga única de una fuente mixta ni ingestión de M3U.

`CatalogStagingRepository` conserva los bytes originales, su digest y versión
de parser; una clave idempotente por fuente solo puede reutilizarse con los
mismos bytes y versión. Registra conflictos y reanuda lotes bajo bloqueo,
verificando los registros previamente guardados. Las colisiones y coincidencias
quedan pendientes; no hay resolución manual implementada. El repositorio de
evidencias serializa estación y luego intento, conserva revisiones y rechaza
reentregas incompatibles. Ninguno está conectado a las API o a la aplicación.
Los permisos de inserción directa no obligan a otros clientes SQL a seguir ese
orden; antes de habilitar trabajos reales debe restringirse el acceso a un
procedimiento controlado o garantizarse y probarse ese contrato en todos los
escritores.

**Staging no es publicación:** todavía faltan conciliación contra el catálogo
ya existente y entre importaciones, resolución de conflictos, creación
transaccional de estaciones, URLs, fuentes y procedencias, conservación
verificada de estados y evidencias históricas, y publicación atómica.
Tampoco se ha probado una restauración con datos reales. Los límites de JSONB
fuera del staging siguen pendientes.

## Auditoría parcial fuera de PostgreSQL

`scripts/audit-source-snapshots.cjs` crea un SQLite privado separado: captura
las fuentes TV/radio del registro, incluso deshabilitadas, las tres fuentes
proporcionadas y los dos respaldos locales. También guarda los registros y
alternativas de los JSON actuales. Las capturas son reanudables y guardan
bytes originales; no se modifica PostgreSQL ni los archivos de origen. El
registro local de fuentes de otros navegadores no se incorpora
automáticamente. Una fuente mixta se descarga una vez y las entradas de tipo
incierto quedan pendientes.

Con rutas privadas existentes y una ruta nueva para el staging:

```sh
node scripts/audit-source-snapshots.cjs /ruta/privada/staging.sqlite /ruta/privada/historico.sqlite
node scripts/audit-source-snapshots.cjs /ruta/privada/staging.sqlite /ruta/privada/historico.sqlite --retry-redirects
node scripts/audit-source-snapshots.cjs /ruta/privada/staging.sqlite /ruta/privada/historico.sqlite --refresh-defaults
node scripts/audit-source-snapshots.cjs /ruta/privada/staging.sqlite /ruta/privada/historico.sqlite --refresh=original
node scripts/audit-source-snapshots.cjs --streams /ruta/privada/staging.sqlite 30
node scripts/report-source-audit.cjs /ruta/privada/staging.sqlite /ruta/privada/historico.sqlite /ruta/privada/informe.md
```

El segundo comando solo reintenta redirecciones previamente aplazadas.
Los comandos `--refresh` consultan las cinco fuentes predeterminadas o una
fuente configurada, respectivamente. Añaden capturas e interpretaciones en
`snapshot_attempts` y `snapshot_attempt_entries`; no reemplazan `snapshots`,
`entries` ni su clasificación histórica. Una captura nueva todavía no se
incorpora al listado clasificado: requiere clasificación y conciliación propias.
Haz y verifica un respaldo privado antes de escribir en un staging existente.
El informe no sobrescribe un archivo existente. El histórico se abre solo para
lectura y sus hashes sirven para comparar URLs, no para reconstruir las que
faltan.

Las solicitudes usan la protección de destinos públicos existente, son
secuenciales y tienen límites de tiempo y tamaño. Las capturas de fuentes
permiten hasta cuatro redirecciones públicas sin parámetros y registran sus
saltos. Las comprobaciones de streams aplazan destinos o redirecciones con
parámetros, credenciales visibles, rutas potencialmente autenticadas y contenido cifrado;
estas heurísticas no identifican todos los mecanismos de acceso restringido.
También se aplazan orígenes que respondan con rechazo o limitación. El número
del tercer comando limita los intentos de red de esa ejecución; las URLs no
intentadas o aplazadas no son fallos confirmados. El comando de comprobación
por lotes no reintenta una URL que ya comprobó; la recarga administrativa
guarda los intentos individuales por separado.

Las vistas `station_candidates` y `station_url_candidates` son apariciones
trazables, no estaciones consolidadas; `shared_source_urls`,
`exclusive_source_urls`, `possible_external_ids` y `possible_name_matches`
identifican candidatos, no identidades confirmadas. La exclusividad de una URL
no demuestra exclusividad de una estación. Los resultados técnicos no prueban
reproducción ni autorización y no modifican estados. Continúan pendientes la
conciliación manual, la publicación transaccional y la verificación de
reproducción por estación-URL.

El SQLite, el informe y sus directorios deben permanecer privados; el SQLite
puede contener URLs, parámetros y metadatos sensibles. Nunca los publiques.
Esta herramienta no recupera los detalles que faltan en la base histórica ni
evita autenticación, DRM o restricciones.

La revisión administrativa local admite `M3UA_SOURCE_STAGING_FILE` con la ruta
absoluta del SQLite privado, fuera del proyecto, propiedad del usuario del
servidor y sin permisos de grupo ni otros. Para actualizar fuentes desde el
panel, configura además `M3UA_SOURCE_HISTORY_FILE` con la ruta absoluta de la
auditoría histórica, fuera del proyecto y no modificable por otros usuarios.
La actualización ejecuta el script local y requiere Node.js, TypeScript y las
dependencias instaladas; no está preparada para entornos efímeros sin esos
archivos. No configura ni despliega automáticamente ninguna de estas rutas.
El acceso a la API exige sesión de propietario, origen válido para escrituras
y respuestas privadas sin caché. El listado contiene apariciones de la última
captura válida de cada fuente, no estaciones únicas. Las alternativas son
candidatas por identificador compartido, sin fusionar identidades, y omiten
direcciones no aptas para mostrar.

La carga normal de TV y radio también requiere `M3UA_SOURCE_STAGING_FILE` y un
Node.js con `node:sqlite`. Comprueba la huella y el recuento de las capturas,
clasifica únicamente con señales de las fuentes y deja aparte lo indeterminado.
La respuesta pública contiene solo campos de presentación y direcciones que
superan filtros conservadores; esos filtros no garantizan detectar todas las
direcciones privadas. No usa los JSON reducidos como respaldo automático y,
si falta el inventario privado, falla en lugar de sustituirlo por ellos.

La recarga administrativa agrega intentos a `phase62_stream_attempts`, con la
fuente, captura, aparición y URL comprobadas; conserva los intentos anteriores
de `phase61_stream_attempts`. Usa la inspección existente, aplaza destinos
sensibles y no modifica la actividad, la autorización ni PostgreSQL. Un
resultado técnico favorable no confirma reproducción; un fallo no confirma
inactividad. La proyección pública puede incluir registros clasificados de
capturas nuevas, pero no publica la procedencia ni la evidencia.

## Clasificación local de la fase 5.2

Sobre el SQLite privado existente, y sin realizar conexiones de red:

```sh
node scripts/classify-source-staging.cjs /ruta/privada/staging.sqlite
node scripts/report-phase52.cjs /ruta/privada/staging.sqlite /ruta/privada/informe-nuevo.md /ruta/privada/resumen-nuevo.json
```

El clasificador conserva las entradas y registra la procedencia mediante
`source_id` y el ordinal de entrada válida de la captura. Usa atributos
explícitos, una coincidencia inequívoca de URL e identificador con el catálogo,
y grupos claros; un nombre aislado no determina el tipo. Las contradicciones
y los casos insuficientemente documentados quedan sin determinar. La
clasificación no es una verificación de actividad ni de autorización.

La versión y la huella de entrada permiten reanudar lotes transaccionales sin
duplicarlos; si cambia el contenido de entrada se requiere otra versión.
Conserva un respaldo privado antes de procesar. El informe y el resumen se
crean sin sobrescribir archivos existentes. Las coincidencias de identidad,
URLs exclusivas y alternativas requieren conciliación; no son fusiones ni
prueban exclusividad de estaciones.

La prioridad futura debe pertenecer a cada relación estación-URL y guardar
versión, fecha y evidencia histórica, incluidas franjas horarias y
recuperaciones. Sin datos suficientes no habrá puntuación. No hay fórmula,
umbrales ni transiciones automáticas aprobadas; un fallo aislado no demuestra
inactividad y la prioridad no sustituye la autorización.

El panel de Configuración puede leer el resumen agregado mediante
`M3UA_AUDIT_SUMMARY_FILE`, una ruta absoluta a un archivo regular, privado,
propiedad del usuario del servidor y fuera del proyecto. Sin configuración el
panel informa que no está disponible. Su API exige la sesión administrativa
existente, devuelve `no-store` y no ofrece las URLs del staging. Las API de
comprobación técnica también exigen sesión administrativa y origen permitido.
La configuración del archivo y el despliegue no se realizan automáticamente.

**Privacidad global pendiente:** las semillas originales se leen ahora en el
servidor y la página pública recibe una proyección sin historial ni registros
deshabilitados. La ruta de semillas administrativas exige sesión. El
reproductor ya no muestra ni registra sus detalles técnicos, pero todavía no
hay una vista administrativa equivalente para esos diagnósticos. Los datos
heredados de `localStorage`, los archivos estáticos públicos y las copias
previamente compiladas o versionadas requieren revisión y recuperación
separadas. La protección del resumen no demuestra privacidad integral ni
revoca datos ya entregados al navegador; no se ha validado una sesión real.

## Migración y recuperación futuras

Antes de una importación real, con aprobación expresa: respaldar los JSON y
exportaciones de cada navegador, verificar los respaldos y conciliar sus
conflictos; completar y probar la publicación idempotente con datos sintéticos;
ensayar conteos, alternativas y procedencias; respaldar PostgreSQL y ensayar
restauración en un destino aislado aprobado; importar y verificar antes de
conmutar las lecturas. Mantener el sistema anterior disponible y detener
escrituras durante la conmutación.

Ante una reversión, detener escrituras y respaldar primero el estado actual;
volver a la lectura anterior solo tras conciliar los cambios realizados.
El respaldo de fase 4 estaba vacío y el de fase 5 contiene el esquema previo
a roles: ninguno demuestra recuperación de catálogos. No restaurarlos sobre
datos existentes ni eliminar roles, tablas o registros automáticamente.

## Desarrollo local

El servicio de `compose.postgres.yml` utiliza PostgreSQL 16, el contenedor
`m3ua-postgres`, el volumen Docker `m3ua-postgres-data` y el puerto
`127.0.0.1:5433`. No utiliza el contenedor de otro proyecto en 5432.

Guarda un archivo privado fuera del repositorio, por ejemplo
`~/.config/m3ua/postgres.env`, con permisos restrictivos. Debe contener
`M3UA_POSTGRES_PASSWORD`, `M3UA_DB_ENV=local`, `DATABASE_URL` y, para probar
operaciones directas, `DATABASE_URL_UNPOOLED`. Las dos URLs locales deben usar
el usuario y la base `m3ua`, host `127.0.0.1`, puerto `5433`, y la contraseña
del archivo. No compartas el archivo ni su contenido. El volumen conserva la
contraseña inicial: cambiar solo el archivo no rota la contraseña de una base
ya inicializada.

Para crear el archivo por primera vez sin imprimir la contraseña:

```sh
umask 077
mkdir -p "$HOME/.config/m3ua"
node <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const password = require('node:crypto').randomBytes(32).toString('base64url');
const file = path.join(process.env.HOME, '.config/m3ua/postgres.env');
const url = `postgresql://m3ua:${password}@127.0.0.1:5433/m3ua?sslmode=disable`;
fs.writeFileSync(file, `M3UA_POSTGRES_PASSWORD=${password}\nM3UA_DB_ENV=local\nDATABASE_URL=${url}\nDATABASE_URL_UNPOOLED=${url}\n`, { flag: 'wx', mode: 0o600 });
NODE
```

El comando se niega a sobrescribir un archivo existente. Comprueba que el
directorio y el archivo son privados y pertenecen al propietario.

```sh
docker compose --env-file "$HOME/.config/m3ua/postgres.env" -f compose.postgres.yml up -d
node --env-file="$HOME/.config/m3ua/postgres.env" scripts/check-postgres.cjs
node --env-file="$HOME/.config/m3ua/postgres.env" scripts/check-postgres.cjs --direct
```

La prueba comprueba autenticación, versión, identidad de base y usuario,
`SELECT 1` y que la transacción sea de solo lectura. El script cierra sus
conexiones. Para detener el servicio sin borrar datos, usa
`docker compose --env-file "$HOME/.config/m3ua/postgres.env" -f compose.postgres.yml stop`.
No uses opciones que eliminen el volumen como procedimiento de parada.
Variables ya definidas en el entorno prevalecen sobre `--env-file`; evita
mezclarlas con credenciales de otro entorno.

### Incorporación local de TV y radio

Antes de importar, crea respaldos privados de ambos JSON y verifica que sus
bytes coincidan. Con el esquema existente y el archivo privado de configuración:

```sh
node --env-file="$HOME/.config/m3ua/postgres.env" scripts/import-postgres-catalog.cjs
node --env-file="$HOME/.config/m3ua/postgres.env" scripts/test-postgres-import.cjs
```

La importación conserva los bytes originales en `import_artifacts`, registra
conflictos y crea una estación por registro sin fusionar nombres ni URLs.
Las estaciones y sus direcciones se incorporan deshabilitadas y pendientes.
Repetirla con los mismos bytes no modifica las estaciones; un contenido
distinto se rechaza para revisión, sin sobrescribir cambios existentes. La
prueba de integración requiere que ambas importaciones ya estén confirmadas
y sus respaldos coincidan con los JSON.

La lectura administrativa de los registros importados utiliza PostgreSQL.
La lectura pública, la publicación autorizada, la comprobación por registro
con evidencia persistida y el filtro de activos aún no están integrados.
La comprobación técnica existente no demuestra reproducción, y no hay
umbrales aprobados para activar automáticamente estaciones.

## Neon y Vercel

La conexión de aplicación usa por defecto `DATABASE_URL`; la directa utiliza
`DATABASE_URL_UNPOOLED`. Si Neon-Vercel ha creado nombres con prefijo, configura
en el servidor `M3UA_DATABASE_URL_ENV` y `M3UA_DATABASE_DIRECT_URL_ENV` con los
**nombres** reales de esas variables, no con sus valores. Por ejemplo, podrían
seleccionar `ALMACENAMIENTO_DATABASE_URL` y
`ALMACENAMIENTO_DATABASE_URL_UNPOOLED`. Estos nombres son ejemplos, no nombres
confirmados para este proyecto. Nunca uses un alias `NEXT_PUBLIC_*`.

Configura `M3UA_DB_ENV=production` exclusivamente en el entorno de producción.
En un proceso `NODE_ENV=production` se requiere `VERCEL_ENV=production`; las
previsualizaciones y el entorno de desarrollo Vercel quedan bloqueados.
Confirma que Vercel expone `VERCEL_ENV`; no lo configures manualmente para
disfrazar una preview. Para habilitar preview en el futuro hará falta una
política probada con una rama y credenciales aisladas; esta fase no la habilita.

El endpoint de aplicación debe ser Neon con sufijo `-pooler` en su primera
etiqueta; el directo no debe tenerlo. Se exige `sslmode=require` o
`sslmode=verify-full` y se verifican certificado y nombre de host. Se admite
`channel_binding=require` y se exige efectivamente cuando está indicado; si se
omite se prefiere cuando el servidor lo ofrece. Los parámetros no reconocidos
se rechazan. No se debe relajar TLS ni eliminar requisitos de la URL para
sortear un error.

Desde un entorno autorizado y ya configurado, ejecuta:

```sh
npm run check:postgres
npm run check:postgres -- --direct
```

Estas pruebas ejecutan exclusivamente una transacción de lectura con `SELECT 1`
y metadatos. No imprimen cadenas de conexión ni errores originales del driver.
No se han consultado los secretos ni los nombres reales de la integración del
propietario en Vercel; hay que verificar los nombres y asignar ambos alias si
se usa un prefijo. La conexión directa solo es necesaria para operaciones
directas posteriores.

Se usa postgres.js para Node.js: soporta TLS con validación, channel binding,
consultas en transacciones y pools. Cada proceso reutiliza hasta un pool por
tipo, con máximo tres conexiones para aplicación y una para conexión directa;
hay límites de espera de conexión, cola y consulta. Preparación automática de
sentencias desactivada para compatibilidad con el pool transaccional de Neon.
Esos límites son por proceso, no globales entre todas las funciones serverless.
El uso de Edge Runtime no está implementado.

## Respaldo de localStorage del propietario

1. Abre M3UA en el navegador y origen que contienen los datos. Repite por cada
   navegador y origen que quieras conservar.
2. Revisa `scripts/export-localstorage.js` en el repositorio y pega su contenido
   en la consola de desarrollo del navegador. Ejecútalo solo si confías en el
   archivo. Escribe una etiqueta no sensible para identificar ese navegador.
3. Guarda el JSON descargado cifrado y privado. Puede contener URLs privadas,
   identificadores y datos del navegador; no lo publiques ni lo envíes a terceros.
4. Comprueba que se descargó y conserva una copia protegida. El respaldo incluye
   las claves de catálogos, fuentes, disponibilidad y selección de TV, sus
   valores originales, fecha, origen, etiqueta y agente de usuario. Los valores
   conservan fechas, estados, procedencias y alternativas tal como estaban.

El script solo lee: no modifica ni elimina localStorage. La descarga es una
instantánea del almacenamiento de ese origen, no incluye automáticamente datos
de otros navegadores ni los JSON incorporados del servidor.

Para restaurar después en el **mismo origen**, cierra todas las pestañas de
M3UA. Abre en una pestaña del mismo navegador la ruta `/api/admin/session` del
mismo origen: devuelve JSON y no ejecuta la aplicación. Revisa
`scripts/restore-localstorage.js`, pégalo en la consola de esa pestaña y elige
el respaldo. Tras confirmar, el script solo añade claves de almacenamiento
ausentes y conserva sus valores originales; omite las claves ya presentes, sin
mezclarlas ni sobrescribirlas. La restauración es por clave completa, no por
registro: los conflictos requieren conciliación posterior. Si falla por cuota,
informa cuántas claves se añadieron; no elimina datos. Recarga la página.

El respaldo no es un formato que los importadores actuales acepten directamente.
Estos pueden reiniciar estados de verificación, por lo que no deben usarse para
restaurar esta evidencia. El script de restauración verifica formato, origen y
JSON, pero no sustituye la validación completa de esquemas de la aplicación:
utiliza únicamente respaldos propios y confiables. No se ha ejecutado sobre los
datos reales del propietario.
