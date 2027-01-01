# M3UA: diseño del modelo relacional PostgreSQL

**Estado:** diseño corregido con la opción 1 aprobada. La migración inicial se
ha aplicado al PostgreSQL local de M3UA; este documento sigue describiendo
también procedimientos y adaptaciones posteriores aún no implementados.
Alcance: TV, radio, fuentes, procedencia, auditorías y administración. No
reactiva VOD ni cambia los mecanismos actuales de autenticación o Redis.

## 1. Referencia y principios

Los JSON revisados contienen 139 registros de TV y 290 de radio, todos
`pending`; 139 y 289 están habilitados, respectivamente. Sus arreglos contienen
225 y 867 entradas de procedencia. Radio tiene 20 alternativas adicionales en
14 registros. Hay 8 registros de TV y 9 de radio con `lastChecked`; una fecha
no confirma reproducción ni autorización.

La auditoría anterior informó 34 fuentes, 16.863 hashes de URL distintos y
16.788 sin intento. Esas cifras son evidencia histórica, no se han vuelto a
consultar mediante SQL en esta fase. SQLite conserva hashes y metadatos
parciales: no se reconstruyen URLs ni se atribuyen algoritmos, fechas o
resultados desconocidos.

- Una estación es una entidad TV o radio, independiente de cualquier fuente.
- Una aparición original, una afirmación de procedencia y una asociación de
  URL son hechos diferentes; pueden tener distinta calidad de evidencia.
- Los IDs existentes son texto y deben sobrevivir; UUID internos no los
  reemplazan en las interfaces existentes.
- `active`, `inactive` y `pending` son el único estado de estación. Habilitación,
  disponibilidad técnica y autorización son dimensiones independientes.
- No se descarta información ausente, ambigua o conflictiva y no se fusiona por
  nombre. Las URLs y evidencias pueden contener datos sensibles.

## 2. Diagrama entidad-relación

```mermaid
erDiagram
  sources ||--o{ source_snapshots : tiene
  sources ||--o{ imports : recibe
  imports ||--o{ import_attempts : intenta
  imports ||--o{ import_records : conserva
  source_snapshots ||--o{ source_entries : contiene
  historical_batches ||--o{ source_entries : documenta
  sources ||--o{ source_entries : origina
  source_entries ||--o{ entry_station_links : identifica
  stations ||--o{ entry_station_links : relaciona
  stations ||--o{ station_identifiers : conserva
  stations ||--o{ station_country_tags : agrupa
  stations ||--o{ station_categories : clasifica
  stations ||--o{ station_sources : tiene
  sources ||--o{ station_sources : declara
  station_sources ||--o{ provenance_claims : evidencia
  stations ||--o{ station_streams : ofrece
  stream_urls ||--o{ station_streams : utiliza
  station_streams ||--o{ station_stream_changes : registra
  station_streams ||--o{ station_stream_provenance : atribuye
  station_sources ||--o{ station_stream_provenance : fundamenta
  source_entries o|--o{ station_stream_provenance : respalda
  stream_urls o|--o{ url_fingerprints : identifica
  url_fingerprints ||--o{ audit_work_items : identifica
  audit_runs ||--o{ audit_work_items : incluye
  audit_work_items ||--o{ audit_results : produce
  station_streams ||--o{ playback_attempts : identifica
  playback_attempts ||--o{ playback_observations : registra
  stations ||--o{ authorization_assessments : autoriza
  station_streams o|--o{ authorization_assessments : limita
  stations ||--o{ station_status_events : cambia
  playback_observations o|--o{ station_status_events : evidencia
  authorization_assessments o|--o{ station_status_events : autoriza
  audit_results o|--o{ station_status_events : contextualiza
  stations ||--o{ reconciliation_conflicts : afecta
  imports ||--o{ reconciliation_conflicts : detecta
  audit_work_items ||--o{ work_outbox : despacha
  imports o|--o{ admin_events : registra
  stations o|--o{ admin_events : registra
  sources o|--o{ admin_events : registra
```

`station_streams` y `station_sources` son relaciones identificadas por sus
claves compuestas; el diagrama omite campos y algunas FK para facilitar la
lectura. Las restricciones cruzadas completas se indican abajo.

## 3. Convenciones y tipos

Todos los `id` internos simples son `uuid` generados por el backend. Las fechas
son `timestamptz` en UTC; fechas desconocidas son `NULL`, no la fecha de
importación. `text` conserva cadenas originales y `bytea` hashes binarios.
Los contadores son `integer` o `bigint` no negativos. `jsonb` se reserva para
atributos originales variables, detalles técnicos y metadatos no consultados
como filtros; se valida su forma y tamaño. Versiones de parser, clasificador y
normalización son explícitas.

Se proponen `text` con `CHECK` para dominios cerrados, no valores libres en
JSON ni enums difíciles de evolucionar. `NULL` significa no observado o no
aplicable, nunca éxito ni fracaso. El rol de aplicación solo modifica datos a
través de repositorios y operaciones transaccionales autorizadas; roles de
lectura, escritura y migración serán distintos.

### Fuentes y capturas

**`sources`**

| Campo | Tipo y regla |
|---|---|
| `id` | `uuid` PK |
| `legacy_key` | `text NULL`; identificador registrado y estable, único por comparación exacta cuando se conoce |
| `name`, `origin_url` | `text NULL`; sin inventar nombre ni dirección para fuentes históricas incompletas |
| `format` | `text NULL`: `m3u`, `json`, `manual`, `other` |
| `content_scope` | `text NULL`: `tv`, `radio`, `mixed`; no determina el tipo de cada entrada |
| `enabled` | `boolean NULL`; `NULL` solo cuando el estado histórico no se conoce |
| `last_queried_at`, `created_at`, `updated_at` | `timestamptz`; primera fecha opcional |
| `last_query_status` | `text NULL`: `success`, `failure`, `partial` |
| `config`, `metadata` | `jsonb` de objeto sin credenciales |

Una fuente mixta se descarga una vez por importación y sus entradas se
clasifican individualmente. El estado de consulta describe la fuente, no la
reproducción. Fuentes conocidas únicamente por identificador pueden tener
campos desconocidos nulos y no se descargan automáticamente. La unicidad de
`legacy_key` largo usa índice de digest, comparación exacta y bloqueo
transaccional, no un índice B-tree de texto arbitrariamente largo.

**`source_snapshots`**

`id uuid PK`, `source_id uuid NOT NULL FK sources`, `captured_at timestamptz
NOT NULL`, `content_hash bytea NULL`, `hash_algorithm text NULL`,
`content_artifact_ref text NULL`, `parser_version text NOT NULL`,
`entry_count integer NOT NULL`, `metadata
jsonb`, `created_at timestamptz NOT NULL`. El hash solo representa bytes
completos efectivamente disponibles; ambos campos de hash son simultáneamente
nulos o no nulos. `UNIQUE (id, source_id)` permite verificar FK compuestas.
Una versión de contenido completo se reutiliza por fuente, algoritmo, hash y
versión de parser **tras comparar los bytes o un respaldo íntegro**; los
intentos y consultas repetidos se registran en `import_attempts`, incluso si
se reutiliza la captura. Si no pueden compararse los bytes, registrar conflicto
en vez de afirmar igualdad. El resultado de importación se obtiene mediante
`imports`, no se sobrescribe en la captura.

**`historical_batches`**

`id uuid PK`, `artifact_ref text NOT NULL`, `artifact_digest bytea NULL`,
`digest_algorithm text NULL`, `observed_at timestamptz NULL`,
`imported_at timestamptz NOT NULL`, `completeness text NOT NULL` (`partial` o
`complete`), `metadata jsonb`. Describe procedencia de datos históricos, no
finge que exista una captura de lista. `artifact_ref` es una referencia
privada, no necesariamente una ruta portátil ni un enlace público.

**`source_entries`**

`id uuid PK`, `source_id uuid NOT NULL FK sources`, `snapshot_id uuid NULL`,
`historical_batch_id uuid NULL FK historical_batches`, `ordinal integer NOT
NULL`, `original_id text NULL`, `original_name text NULL`, `original_url text
NULL`, `stream_url_id uuid NULL FK stream_urls`, `url_fingerprint_id uuid
NULL FK url_fingerprints`, `tvg_id text NULL`, `group_name text NULL`,
`country_original text NULL`, `logo_url text NULL`, `content_type text NOT
NULL` (`tv`, `radio`, `pending`, `unsupported`), `classifier_version text
NULL`, `classification_reason text NULL`, `original_metadata jsonb`,
`created_at timestamptz NOT NULL`.

Exactamente uno de `snapshot_id` y `historical_batch_id` existe. La FK
compuesta `(snapshot_id, source_id)` referencia la captura de la misma fuente;
`UNIQUE (id, source_id)` permite mantener esa coherencia en procedencias.
Índices únicos parciales `(snapshot_id, ordinal)` y
`(historical_batch_id, source_id, ordinal)` conservan incluso entradas
repetidas de una misma lista. Una URL real puede faltar; su hash no la
reemplaza. `unsupported` conserva entradas VOD u otras sin convertirlas en
estaciones. Una clasificación ambigua permanece `pending`.

### Identidad, estaciones y procedencia

**`stations`**

`id uuid PK`, `kind text NOT NULL CHECK IN ('tv','radio')`, `name text NOT
NULL`, `name_search text NOT NULL`, `sort_key bytea NOT NULL`, `sort_prefix
bytea NOT NULL`,
`country text NULL`, `category text NULL`, `logo_url text NULL`, `language
text NULL`, `group_name text NULL`, `epg_id text NULL`, `enabled boolean NOT
NULL`, `status text NOT NULL DEFAULT 'pending' CHECK IN
('pending','active','inactive')`, `status_at timestamptz NULL`,
`status_valid_until timestamptz NULL`, `geography_key text NOT NULL`,
`geography_version text NOT NULL`, `last_checked_at timestamptz NULL`,
`last_successful_check_at timestamptz NULL`, `last_played_at timestamptz
NULL`, `consecutive_failures integer NOT NULL DEFAULT 0`,
`consecutive_unreachable_checks integer NOT NULL DEFAULT 0`, `metadata jsonb`,
`created_at`, `updated_at timestamptz NOT NULL`.

`country` admite código ISO conocido o `NULL`; los valores originales no
reconocidos se conservan en la entrada. Categoría y grupo son independientes
aunque hoy puedan coincidir. Nombre, `epg_id`, país y combinación de estos
**no son únicos**. Los contadores son proyecciones recuperables, no pruebas.
Una estación nueva comienza en `pending`; ninguna fuente deshabilitada cambia
`enabled` ni `status` de sus estaciones. Un `active` exige
`status_valid_until` no nulo mediante `CHECK`; su cálculo usa la vigencia más
restrictiva de la política y autorización aplicables.
`sort_key` contiene los bytes de la clave de orden normalizada, sin truncar;
`sort_prefix` contiene sus primeros 256 bytes, con `CHECK` que asegura esa
relación. El prefijo acota el tamaño de las claves B-tree incluso con nombres
largos. El orden definitivo es `(sort_prefix, sort_key, id)` y el segundo
componente desempata prefijos idénticos sin perder información.

**`station_country_tags`**

`id uuid PK`, `station_id uuid NOT NULL FK stations`, `tag_original text NOT
NULL`, `normalized_code text NULL`, `created_at timestamptz NOT NULL`.
Conserva múltiples países y etiquetas no reconocidas sin convertirlas en un
país inventado. `stations.geography_key` es la proyección versionada de la
regla actual `countryGroup`: un solo código válido se agrupa por país;
varios, ninguno, un valor no reconocido o un grupo internacional se agrupan
como `__varied__`. Se recalcula transaccionalmente al cambiar etiquetas,
categorías o grupo. El filtrado y los conteos de la UI usan esta proyección,
no una coincidencia indiscriminada de cualquier país.

**`station_categories`**

`id uuid PK`, `station_id uuid NOT NULL FK stations`, `category text NOT
NULL`, `category_digest bytea NOT NULL`, `created_at timestamptz NOT NULL`.
Conserva múltiples categorías; los valores extensos se comparan completos
después de localizar candidatos por digest, bajo el mismo procedimiento
serializado de URLs. `stations.category` y `group_name` conservan la selección
principal y el grupo; la lista de categorías reproduce la regla actual de
fallback al grupo o «Sin categoría» cuando no hay categorías explícitas.

**`station_identifiers`**

`id uuid PK`, `station_id uuid NOT NULL FK stations`, `namespace text NOT
NULL`, `identifier text NOT NULL`, `identifier_digest bytea NOT NULL`,
`identity_kind text NOT NULL` (`legacy_id`, `tvg_id`, `external_id`,
`api_id`), `verified boolean NOT NULL`, `created_at timestamptz NOT NULL`.
`namespace` distingue archivo, navegador o fuente. El ID original de
`JsonChannel.id` se conserva como `legacy_id`; IDs de API y alternativas se
mantienen con sus espacios de nombres. Un ID externo repetido es indicio, no
prueba universal. La unicidad de IDs internos legados se comprueba por
namespace y cadena exacta en una operación serializada; conflictos de IDs
originales se registran sin descartar ninguna entrada.

**`station_sources`**

`station_id uuid FK stations`, `source_id uuid FK sources`,
`first_observed_at`, `last_observed_at timestamptz NULL`,
`created_at timestamptz NOT NULL`, PK `(station_id, source_id)`. Es el vínculo
consolidado, no una prueba de que cada URL proceda de esa fuente.

**`provenance_claims`**

`id uuid PK`, `station_id uuid NOT NULL`, `source_id uuid NOT NULL`,
`original_id text NULL`, `entry_id uuid NULL`, `import_record_id uuid NULL`,
`claim_ordinal integer NULL`, `origin text NOT NULL` (`entry`, `json`,
`manual`, `historical`), `observed_at timestamptz NULL`,
`created_at timestamptz NOT NULL`. FK `(station_id, source_id)` a
`station_sources`, FK `(entry_id, source_id)` a `source_entries(id,source_id)`
y FK `import_record_id` a `import_records`. Si se dispone de entrada también
se exige su vínculo con la estación mediante `entry_station_links`. La
procedencia sin entrada real se conserva como declaración, no como una entrada
inventada. Los índices idempotentes basados en origen y ordinal conservan
incluso declaraciones repetidas.

**`entry_station_links`**

PK `(entry_id, station_id)`; ambas columnas son FK. `method text NOT NULL`
(`exact_url`, `scoped_id`, `manual`, `legacy`), `decision text NOT NULL`
(`confirmed`, `review`), `decided_at timestamptz NULL`,
`decided_by text NULL`, `metadata jsonb`. Solo enlaces confirmados participan
en la proyección consolidada; candidatos conflictivos no generan fusión
automática. Una corrección conserva el historial en `admin_events`.

### URLs y vínculos

**`stream_urls`**

`id uuid PK`, `original_url text NOT NULL`, `normalized_url text NOT NULL`,
`normalization_version text NOT NULL`, `normalized_digest bytea NOT NULL`,
`protocol text NOT NULL`, `identified_format text NULL`,
`last_checked_at timestamptz NULL`, `last_technical_success boolean NULL`,
`last_http_status smallint NULL`, `last_error_code text NULL`,
`technical_metadata jsonb`, `created_at`, `updated_at timestamptz NOT NULL`.
El formato es lo observado, no una deducción por extensión como prueba.
`last_technical_success` no significa reproducción. El HTTP, si se conoce,
debe estar entre 100 y 599.

La comparación conserva parámetros y su orden, codificación significativa y
componentes que el servidor pueda interpretar; la primera versión solo aplica
transformaciones demostrablemente seguras y documentadas. El original
permanece intacto. Un cambio de algoritmo requiere una versión nueva y
reconciliación; nunca una reescritura silenciosa.

Las URLs pueden exceder el límite de una entrada B-tree, por lo que **no** se
impone `UNIQUE(normalized_url)` de texto completo. Índice B-tree no único
`(normalization_version, normalized_digest)` para localizar candidatos y
comparación posterior de la cadena normalizada completa. La inserción
serializa por versión y digest con bloqueo transaccional, compara texto
exacto y reutiliza el ID solo si coincide. Una colisión de digest conserva
ambas cadenas y abre conflicto; nunca causa una fusión. Se revoca la inserción
directa a los roles ordinarios para que no puedan saltarse el procedimiento.
La misma técnica se usa para identificadores largos; no se pierde un ID
válido por límite de bytes de un índice.

**`url_fingerprints`**

`id uuid PK`, `digest bytea NOT NULL`, `algorithm text NULL`,
`normalization_version text NULL`, `namespace text NOT NULL`,
`stream_url_id uuid NULL FK stream_urls`, `historical_batch_id uuid NULL FK
historical_batches`, `created_at timestamptz NOT NULL`. Un namespace conserva
el contexto del hash histórico. Su asociación a una URL solo se confirma si
se conocen y verifican algoritmo, normalización y cadena; un hash aislado
puede permanecer sin URL. El digest es un índice de candidatos, no prueba
única de identidad. `UNIQUE(id,stream_url_id)` permite que una comprobación
técnica con URL conocida demuestre que utiliza la URL de ese fingerprint.

**`station_streams`**

PK `(station_id, stream_url_id)` con FK a ambas tablas; `preference_order
integer NOT NULL`, `is_primary boolean NOT NULL`, `enabled boolean NOT NULL`,
`created_at`, `updated_at timestamptz NOT NULL`. Una URL puede pertenecer a
varias estaciones sin fusionarlas automáticamente. `preference_order >= 0` y
`UNIQUE (station_id, preference_order) DEFERRABLE` permiten reordenar dentro
de una transacción. Índice único parcial por `station_id WHERE is_primary`
impide dos principales. Si hay asociaciones, una validación de restricción
diferida exige exactamente una principal; una estación sin URL puede tener
cero. La principal puede estar deshabilitada: la selección efectiva del
reproductor usa alternativas habilitadas y no altera el estado administrativo.
Las modificaciones se registran en `admin_events`.

**`station_stream_changes`**

`id uuid PK`, `station_id uuid NOT NULL`, `stream_url_id uuid NOT NULL`,
`old_preference_order integer NULL`, `new_preference_order integer NULL`,
`old_is_primary boolean NULL`, `new_is_primary boolean NULL`,
`old_enabled boolean NULL`, `new_enabled boolean NULL`, `event_id uuid NULL
FK admin_events`, `changed_at timestamptz NOT NULL`. FK compuesta a
`station_streams`; valores anteriores nulos indican creación, no un estado
inventado. La deshabilitación conserva la asociación y su historial.

**`station_stream_provenance`**

`id uuid PK`, `station_id uuid NOT NULL`, `stream_url_id uuid NOT NULL`,
`source_id uuid NOT NULL`, `entry_id uuid NULL`,
`import_record_id uuid NULL`, `original_url text NULL`, `origin_locator text
NULL`, `basis text NOT NULL` (`source_entry`,
`declared_alternative`, `legacy_main_fallback`, `manual`), `created_at
timestamptz NOT NULL`. FK compuestas
a `station_streams(station_id,stream_url_id)` y
`station_sources(station_id,source_id)`; `(entry_id,source_id)` a la entrada
de la fuente y `(entry_id,station_id)` a su enlace con estación cuando
`entry_id` existe. Así no se atribuye una URL de una estación a otra fuente
o entrada distinta. Se conserva la atribución original aun si la fuente está
deshabilitada. `legacy_main_fallback` identifica la atribución usada por el
catálogo existente cuando falta un arreglo explícito; no se presenta como
evidencia de una entrada original. `original_url` y `origin_locator` conservan
la variante exacta y ubicación en el archivo cuando se conocen, incluso si
varias cadenas comparten una URL normalizada.

### Autorización, auditoría y continuidad

**`authorization_assessments`**

`id uuid PK`, `station_id uuid NOT NULL FK stations`, `stream_url_id uuid
NULL`, `coverage text NOT NULL` (`station`, `stream`),
`decision text NOT NULL` (`granted`, `denied`, `revoked`,
`unverified`), `scope text NOT NULL`, `evidence_ref text NULL`, `assessed_at
timestamptz NULL`, `valid_from`, `valid_until timestamptz NULL`,
`assessor text NULL`, `created_at timestamptz NOT NULL`. Si se indica URL,
FK compuesta `(station_id,stream_url_id)` a `station_streams`. Una autorización
requiere alcance aplicable, evidencia verificable y fecha vigente; booleanos
históricos se conservan como declaraciones, no se transforman en permisos
confirmados. Sin fecha o respaldo suficiente la decisión efectiva es
`unverified`.

La cobertura `station` exige `stream_url_id IS NULL`; `stream` exige una URL
no nula y la FK compuesta a `station_streams`. `scope` sigue describiendo el
uso autorizado y no se confunde con `coverage`. Se declaran
`UNIQUE(id,station_id,coverage)` y `UNIQUE(id,station_id,stream_url_id)` para
las FK de eventos. Estas restricciones no prueban vigencia ni derechos.

**`audit_runs`**

`id uuid PK`, `source_id uuid NULL FK sources`, `import_id uuid NULL FK
imports`, `historical_batch_id uuid NULL FK historical_batches`,
`requested_at`, `started_at`, `finished_at timestamptz NULL`, `state text NOT
NULL` (`queued`, `running`, `completed`, `partial`, `failed`, `cancelled`),
`policy_version text NULL`, `target_count bigint NULL`, `metadata jsonb`.
Los tiempos desconocidos de una auditoría histórica permanecen nulos. Una
fuente solo se declara completamente auditada cuando todo el alcance de su
captura tiene resultado final o excepción documentada, no solo por existir un
run.

**`audit_work_items`**

`id uuid PK`, `run_id uuid NOT NULL FK audit_runs`, `fingerprint_id uuid NOT
NULL FK url_fingerprints`, `stream_url_id uuid NULL`, `state text NOT NULL` (`queued`, `leased`,
`retry_wait`, `done`, `blocked_missing_url`, `permanent_failure`),
`attempt_count integer NOT NULL DEFAULT 0`, `next_attempt_at timestamptz
NULL`, `lease_token uuid NULL`, `lease_expires_at timestamptz NULL`,
`last_error_code text NULL`, `created_at`, `updated_at timestamptz NOT NULL`,
`UNIQUE(run_id,fingerprint_id)`. Un hash sin URL queda
`blocked_missing_url`; no se solicita una URL imaginaria. Además,
`UNIQUE(id,stream_url_id)` y FK `(fingerprint_id,stream_url_id)` a
`url_fingerprints(id,stream_url_id)` vinculan la URL cuando se conoce. Con
URL nula, la FK simple de `fingerprint_id` permanece obligatoria.

**`audit_results`**

`id uuid PK`, `work_item_id uuid NOT NULL FK audit_work_items`,
`stream_url_id uuid NULL`, `attempt_no integer NOT NULL`, `checked_at timestamptz NULL`,
`http_status smallint NULL`, `dns_result text NULL`, `tls_result text NULL`,
`mime_type text NULL`, `identified_format text NULL`,
`connection_result text NOT NULL`, `manifest_result text NOT NULL`,
`segment_result text NOT NULL`, `error_class text NULL`,
`error_code text NULL`, `evidence_ref text NULL`, `metadata jsonb`,
`created_at timestamptz NOT NULL`, `UNIQUE(work_item_id,attempt_no)` y
`UNIQUE(id,stream_url_id)`. FK `(work_item_id,stream_url_id)` a
`audit_work_items(id,stream_url_id)` cuando se identifica la URL. La FK simple
del trabajo sigue siendo obligatoria cuando la URL es nula.
Cada etapa usa `not_tested`, `passed`, `failed` o `inconclusive`. `checked_at`
puede ser nulo para evidencia histórica sin fecha; no significa prueba nueva.
Detalles de redirección, DNS, TLS y manifiesto van en metadatos estructurados
limitados y redactados; resultados básicos y filtros no dependen de JSONB.
El registro es append-only y no contiene etapas de reproducción ni exige una
estación. Una respuesta 200/206 no implica reproducción.

**`playback_attempts`**

`id uuid PK`, `request_key uuid NOT NULL UNIQUE`, `station_id uuid NOT NULL`,
`stream_url_id uuid NOT NULL`, `created_at timestamptz NOT NULL`,
`UNIQUE(id,station_id,stream_url_id)`. FK `(station_id,stream_url_id)` a
`station_streams`. Identifica una ejecución real en una relación concreta;
`request_key` identifica la solicitud lógica, no la URL ni la estación por
separado. No registra credenciales ni datos del navegador.

**`playback_observations`**

`id uuid PK`, `attempt_id uuid NOT NULL`, `station_id uuid NOT NULL`,
`stream_url_id uuid NOT NULL`, `revision integer NOT NULL CHECK (revision >
0)`, `observed_at timestamptz NULL`, `observer_kind text NOT NULL`
(`automated`, `human`, `historical`), `playback_start_result text NOT NULL`,
`playback_continuity_result text NOT NULL`, `video_image_result text NOT
NULL`, `human_audible_result text NOT NULL`, `error_code text NULL`,
`evidence_ref text NULL`, `created_at timestamptz NOT NULL`.
`UNIQUE(attempt_id,revision)` y `UNIQUE(id,station_id,stream_url_id)`.
FK `(station_id,stream_url_id)` a `station_streams` y
`(attempt_id,station_id,stream_url_id)` a
`playback_attempts(id,station_id,stream_url_id)`. Todas esas columnas son
obligatorias: no se puede ocultar un componente nulo para eludir una FK.

Las cuatro etapas usan `not_tested`, `passed`, `failed` o `inconclusive`;
audio audible `passed` exige testimonio humano verificable, no se infiere de
ninguna etapa técnica. Una revisión es una instantánea completa de la
evidencia de ese intento; añadir una revisión no modifica ni borra anteriores.
Una declaración histórica sin estación o URL identificable permanece en el
respaldo/importación histórica, no se asigna a una observación ficticia.

**`work_outbox`**

`id uuid PK`, `work_item_id uuid NOT NULL FK audit_work_items`, `generation
integer NOT NULL`, `event_type text NOT NULL`, `created_at timestamptz NOT
NULL`, `delivered_at timestamptz NULL`, `attempts integer NOT NULL DEFAULT 0`,
`UNIQUE(work_item_id,generation,event_type)`. Se crea en la misma transacción
que el trabajo y se entrega a Redis/QStash de forma idempotente. Redis sigue
existiendo; no se propone sustituir sus mecanismos de sesión o rate limiting.

**`station_status_events`**

`id uuid PK`, `station_id uuid NOT NULL FK stations`, `stream_url_id uuid
NULL`, `from_status text NULL`, `to_status text NOT NULL`, `reason_code text
NOT NULL`, `policy_version text NOT NULL`, `audit_result_id uuid NULL`,
`playback_observation_id uuid NULL`, `authorization_assessment_id uuid NULL`,
`authorization_coverage text NULL`, `authorization_stream_url_id uuid NULL`,
`occurred_at timestamptz NOT NULL`, `actor text NOT NULL`.

FK `(station_id,stream_url_id)` a `station_streams`;
`(playback_observation_id,station_id,stream_url_id)` a
`playback_observations(id,station_id,stream_url_id)`;
`(audit_result_id,stream_url_id)` a `audit_results(id,stream_url_id)`;
`(authorization_assessment_id,station_id,authorization_coverage)` a
`authorization_assessments(id,station_id,coverage)`; y
`(authorization_assessment_id,station_id,authorization_stream_url_id)` a
`authorization_assessments(id,station_id,stream_url_id)`. Las FK compuestas
opcionales usan `MATCH SIMPLE`; los `CHECK` siguientes cierran sus vías de
omisión por `NULL`:

1. Si existe `playback_observation_id` o `audit_result_id`, `stream_url_id`
   debe ser no nulo.
2. Sin autorización, los tres campos `authorization_assessment_id`,
   `authorization_coverage` y `authorization_stream_url_id` son nulos.
3. Con autorización, el ID y la cobertura son no nulos. Para cobertura
   `station`, `authorization_stream_url_id` es nulo; para `stream`, debe ser
   no nulo e igual a `stream_url_id`, que también debe ser no nulo.
4. El `CHECK` de alternativas de autorización se evalúa con `IS TRUE`, para
   rechazar `NULL`/desconocido en vez de aceptarlo como ocurre con un `CHECK`
   ordinario de PostgreSQL.

La FK de cobertura comprueba que la evaluación sea efectivamente general o de
URL; la FK adicional verifica la misma URL en el segundo caso. Una transición y
la actualización de `stations` se confirman juntas. Ninguna FK demuestra por
sí sola una autorización vigente ni activa automáticamente una estación.

Ejemplo de la expresión exacta del `CHECK` de los tres campos de autorización;
es diseño, **no ejecutado**. Se complementa con las cinco FK anteriores:

```sql
CHECK ((
  (authorization_assessment_id IS NULL AND authorization_coverage IS NULL
   AND authorization_stream_url_id IS NULL)
  OR
  (authorization_assessment_id IS NOT NULL AND authorization_coverage = 'station'
   AND authorization_stream_url_id IS NULL)
  OR
  (authorization_assessment_id IS NOT NULL AND authorization_coverage = 'stream'
   AND stream_url_id IS NOT NULL AND authorization_stream_url_id IS NOT NULL
   AND authorization_stream_url_id = stream_url_id)
) IS TRUE)
```

Los otros dos `CHECK` son
`playback_observation_id IS NULL OR stream_url_id IS NOT NULL` y
`audit_result_id IS NULL OR stream_url_id IS NOT NULL`. Las FK compuestas se
apoyan en los `UNIQUE` explícitos de las tablas padre, aunque sus IDs ya sean
PK: PostgreSQL necesita una clave única que coincida con las columnas
referenciadas.

### Importaciones, conflictos y administración

**`imports`**

`id uuid PK`, `source_id uuid NOT NULL FK sources`, `snapshot_id uuid NULL`,
`idempotency_key uuid NOT NULL`, `parser_version text NOT NULL`,
`state text NOT NULL` (`staging`, `ready`, `committed`, `failed`,
`cancelled`), `received_count`, `new_count`, `updated_count`,
`duplicate_count`, `conflict_count`, `pending_count bigint NOT NULL DEFAULT
0`, `started_at`, `finished_at timestamptz NULL`, `created_at timestamptz NOT
NULL`, `metadata jsonb`. `UNIQUE(source_id,idempotency_key)`; FK compuesta
`(snapshot_id,source_id)` a la fuente correcta. Los contadores describen el
resultado de una importación lógica; debe documentarse que sus categorías
pueden solaparse y no sumarse como partición.

**`import_attempts`**

`id uuid PK`, `import_id uuid NOT NULL FK imports`, `attempt_no integer NOT
NULL`, `started_at`, `finished_at timestamptz NULL`, `outcome text NOT NULL`
(`running`, `success`, `failure`, `interrupted`, `not_modified`),
`error_code text NULL`, `metadata jsonb`, `UNIQUE(import_id,attempt_no)`.
Los fallos se registran aun cuando se revierte la transacción de publicación.

**`import_records`**

`id uuid PK`, `import_id uuid NOT NULL FK imports`, `ordinal bigint NOT
NULL`, `payload jsonb NOT NULL`, `outcome text NOT NULL` (`staged`,
`accepted`, `duplicate`, `conflict`, `pending`, `unsupported`), `station_id
uuid NULL FK stations`, `created_at timestamptz NOT NULL`,
`UNIQUE(import_id,ordinal)`. Es staging y procedencia de los registros JSON
existentes, con acceso restringido; preserva propiedades y declaraciones
originales sin convertirlas en evidencias verificadas. JSONB no preserva
espacios ni orden textual: el respaldo original cifrado sigue siendo la
fuente para restauración byte a byte. El material de staging no es público.

**`reconciliation_conflicts`**

`id uuid PK`, `import_id uuid NULL FK imports`, `entry_id uuid NULL FK
source_entries`, `station_id uuid NULL FK stations`, `stream_url_id uuid NULL
FK stream_urls`, `conflict_type text NOT NULL`, `state text NOT NULL`
(`open`, `resolved`, `dismissed`), `details jsonb`, `created_at timestamptz
NOT NULL`, `resolved_at timestamptz NULL`, `resolution_event_id uuid NULL FK
admin_events`. Un conflicto puede incluir varios candidatos en detalles
estructurados sin URLs ni secretos; sus referencias completas se conservan
en las tablas originales. La resolución manual es auditable.

**`catalog_revisions`**

`kind text PK CHECK IN ('tv','radio')`, `revision bigint NOT NULL`,
`updated_at timestamptz NOT NULL`. Cada publicación o modificación que altere
resultados públicos incrementa la revisión afectada en la misma transacción;
una fuente mixta puede incrementar ambas. La API incorpora revisión, filtros
y selección de fuentes a la versión/cursor y conserva el contrato actual de
`offset` y `version` durante la transición. Si cambia la revisión entre
páginas, responde 409 como hoy. Cada página lee revisión y datos en una
transacción corta de lectura con snapshot coherente. El cursor también vence
antes de la primera caducidad de estado pertinente; una página posterior con
cursor vencido responde 409 y reinicia, aunque no haya habido escritura.

**`admin_events`**

`id uuid PK`, `occurred_at timestamptz NOT NULL`, `actor_type text NOT NULL`
(`owner`, `system`, `unattributed`), `action text NOT NULL`, `station_id uuid NULL FK
stations`, `source_id uuid NULL FK sources`, `import_id uuid NULL FK imports`,
`audit_run_id uuid NULL FK audit_runs`, `stream_url_id uuid NULL FK
stream_urls`, `details jsonb`, `request_id uuid NULL`. Puede vincularse a
varios objetos relacionados. `details` admite solo campos permitidos y
redactados; no contraseñas, tokens, cookies, cadenas de conexión ni URLs con
parámetros sensibles. Solo inserción para el rol de aplicación; retención y
acceso restringidos. `unattributed` conserva un evento histórico cuyo actor
no se conoce; `owner` no inventa cuentas adicionales.

## 4. Integridad, consolidación e índices

1. Bloquear la estación al cambiar sus alternativas o principal. El índice
   parcial y la restricción diferida impiden múltiples principales o dejar una
   estación con alternativas sin principal. Operaciones de cambio actualizan
   procedencias e historial en la misma transacción. Al cambiar la principal,
   se desmarca la anterior antes de marcar la nueva, manteniendo el bloqueo.
2. Desduplicar URLs por versión y cadena normalizada exacta, con el bloqueo
   descrito. `original_id` se compara dentro de su fuente/namespace y jamás se
   impone único sobre apariciones: las listas pueden repetirlo con varias
   URLs. Identificadores contradictorios o homónimos abren conflicto.
3. La coincidencia exacta de URL o identificador es candidata; antes de
   vincular se comprueba tipo y evidencia. Una URL compartida por TV y radio,
   o un ID con metadatos incompatibles, no fusiona automáticamente y se
   aparta para revisión. Nombre normalizado, país y grupo solo ayudan a
   detectar candidatos.
4. Nunca se borran registros por ausencia en una captura. La última presencia
   se infiere de las entradas/capturas; se documenta ausencia solo tras una
   importación completa exitosa. Ni error de fuente ni deshabilitación
   modifican automáticamente estado o habilitación de estaciones.
5. Se usan FK `ON DELETE RESTRICT` por defecto y registros append-only para
   evidencia y actividad. Ninguna cascada borra historia. Una eliminación
   excepcional requiere procedimiento explícito, respaldo y autorización.
6. Índices: `(kind,enabled,sort_prefix,id)` para paginación general y
   `(kind,enabled,geography_key,status,sort_prefix,id)` para filtros;
   índice adicional `(kind,enabled,status,sort_prefix,id)` según planes
   medidos. Los empates del prefijo se ordenan por la clave completa sin
   indexarla; GIN trigram
   `name_search gin_trgm_ops` para búsqueda de subcadenas. Índices
   `station_country_tags(station_id)` y
   `station_categories(category_digest,station_id)` permiten consultar sus
   valores sin indexar texto potencialmente demasiado largo. Requiere verificar
   disponibilidad de `pg_trgm` en Neon antes de la migración.
7. Índices en cada FK de acceso frecuente; en particular
   `station_sources(source_id,station_id)`,
   `station_stream_provenance(source_id,station_id,stream_url_id)`,
   `source_entries(source_id,snapshot_id,ordinal)`,
   `audit_results(work_item_id,attempt_no DESC)` y
   `audit_work_items(state,next_attempt_at)` parcial para trabajo pendiente.
   Índices de digest no son una prueba criptográfica de identidad.
8. Los identificadores internos persistentes tienen una asignación estable
   al importar; IDs y aliases históricos de la API se mantienen para no romper
   disponibilidad local y selección. No se asigna un UUID nuevo en cada
   importación.
9. `updated_at` se establece en la transacción que cambia el registro;
   eventos y resultados no se actualizan ni borran para simular una nueva
   observación. `CHECK` valida estados, fechas y contadores; invariantes entre
   filas se aplican mediante procedimientos y restricciones diferidas con
   bloqueo. No hay `CHECK` que afirme validar una URL o una licencia.
10. Una procedencia que cita `entry_id` exige vínculo `confirmed`, no uno
    todavía en revisión; un fingerprint con URL y una entrada que cita ambos
    deben corresponder a la misma URL verificada. Se comprueba dentro del
    procedimiento transaccional, además de las FK.
11. Las FK compuestas de intentos, observaciones y eventos vinculan la misma
    estación y URL, aun cuando varias estaciones compartan URL. La evaluación
    de autorización citada debe ser de la misma estación y, si cubre una URL
    concreta, de la URL del evento. Un resultado técnico solo puede citarse
    en un evento si su URL conocida coincide con la del evento. No se usa
    `metadata` para estas relaciones.
12. Índices para las FK y consultas de historial:
    `playback_attempts(station_id,stream_url_id,created_at)`,
    `playback_observations(station_id,stream_url_id,observed_at DESC)`,
    `station_status_events(station_id,occurred_at DESC)`, además de los índices
    únicos necesarios para las FK descritas. Resultados, intentos,
    observaciones y evaluaciones de autorización son append-only para roles
    ordinarios; ni su identidad ni su evidencia se reasignan o sobrescriben.

## 5. Reglas de estado y autorización

Una versión de política aprobada debe especificar vigencia, duración mínima
de continuidad y número/separación de fallos que constituyen persistencia.
Esos umbrales aún no están aprobados: hasta entonces no se activa
automáticamente ningún registro.

| Transición | Condición |
|---|---|
| Nuevo → `pending` | Siempre; incluso si HTTP responde o el JSON dice activo. |
| `pending` → `active` | Autorización vigente para una URL de esa estación y evidencia conforme a la política de inicio y continuidad; TV requiere además imagen confirmada. Radio no requiere fingir escucha humana. |
| `active` → `pending` | La evidencia deja de ser suficiente, caduca, o la autorización se revoca/caduca; un error aislado no se convierte en fallo persistente. |
| `pending` o `active` → `inactive` | Fallo persistente confirmado según política, con evidencia de intentos independientes; no basta un error temporal o una ausencia en la lista. |
| `inactive` → `pending` | Existe nueva evidencia que cuestiona el fallo persistente, sin satisfacer aún todos los criterios de activación. |
| `inactive` → `active` | Se cumplen nuevamente todos los criterios de autorización y reproducción de `active`. |

La autorización es independiente de `enabled` en fuente, estación y URL.
`inactive` no significa desautorizado. La escucha humana se conserva como una
etapa aparte; sin observación permanece `not_tested`.

La interfaz actual también calcula disponibilidad local por alternativa y
puede utilizar el resultado técnico para su indicador. El adaptador futuro
debe conservar esa selección y sus datos por dispositivo, pero distinguir
claramente el indicador técnico del estado certificado de estación: no debe
presentar como `active` certificado una comprobación HTTP aislada. Este
cambio de interpretación requiere pruebas y comunicación antes del corte.

`stations.status` es una proyección actualizada transaccionalmente con sus
eventos. Si una autorización o evidencia vence por el paso del tiempo, la
API debe devolver `pending` en lugar de un `active` caducado incluso antes de
que un trabajador actualice la proyección. Revocaciones, resultados nuevos y
resoluciones recalculan la estación en la misma transacción. Evidencia y
eventos no se borran; acceso de escritura directa restringido evita saltar
estas comprobaciones.

## 6. Transacciones, reanudación y seguridad

- Se asigna una `idempotency_key` estable a cada importación lógica; reintentos
  reutilizan esa clave. Un nuevo análisis deliberado usa otra clave y un nuevo
  intento, aunque pueda reutilizar la captura sin duplicar entradas.
- La descarga se valida y procesa fuera de una transacción de escritura larga.
  Staging y progreso se confirman por lotes idempotentes; **no** son visibles
  como catálogo publicado. La publicación toma bloqueo de fuente, verifica
  captura completa y conflictos, aplica cambios, procedencia, outbox y estado
  final en una única transacción. Ante error se revierte íntegramente esa
  publicación y se registra el intento fallido en otra transacción.
- Para un volumen que no quepa en una transacción razonable se requiere
  diseñar y probar materialización versionada y cambio atómico de puntero
  antes de importar: confirmar lotes directamente en el catálogo visible no
  cumple la atomicidad. No se fija aquí un umbral arbitrario.
- Los trabajadores reclaman lotes pequeños con `FOR UPDATE SKIP LOCKED`,
  guardan token y caducidad y confirman antes de hacer red. Se renueva o
  recupera el lease vencido. La aceptación de resultado compara token,
  generación e intento bajo bloqueo; entregas duplicadas no duplican
  evidencia. Outbox evita perder el despacho entre PostgreSQL y QStash.
- Cada intento de reproducción tiene `id` y `request_key` estables. Una
  entrega repetida con la misma clave devuelve el intento existente solo si
  estación y URL coinciden; si no, registra conflicto y falla. Un reintento
  real de reproducción recibe una clave e ID nuevos. Las estaciones que
  comparten URL pueden tener intentos independientes y concurrentes.
- Para añadir una observación se bloquea brevemente su intento en una
  transacción, se comprueba la relación estación-URL y se asigna la siguiente
  revisión. La misma entrega reutiliza su ID de observación y revisión: si
  el contenido coincide es idempotente; si difiere es conflicto. Un resultado
  nuevo o una confirmación humana posterior crea una revisión nueva completa,
  nunca sobrescribe la anterior. La inserción y las referencias de un eventual
  evento de estado se confirman juntas; si se crea también el evento, se
  bloquea primero la estación y después el intento, no a la inversa. El bloqueo
  nunca permanece durante la reproducción; para entregas tardías se usa la
  última revisión confirmada.
- La inserción de un evento y la comprobación de su evidencia se hacen en una
  transacción: se bloquea primero la estación y después el intento de
  reproducción, se verifica que la revisión citada sea la última confirmada
  y se revisa la evaluación vigente. Una revocación también bloquea primero la
  estación; en operaciones con varios IDs se bloquean en orden determinista.
  Un fallo de serialización se reintenta con las mismas claves. Las FK
  garantizan identidad, no vigencia, resultado positivo ni permisos reales.
- Pool Neon en modo transaccional: ningún `SET` de sesión, tabla temporal,
  cursor entre peticiones, `LISTEN` o bloqueo de sesión. Transacciones cortas
  usan una conexión durante su duración. No se abre transacción durante
  descargas o reproducción.
- La API backend accede a PostgreSQL; el navegador no recibe credenciales.
  Lectura pública separada de escrituras administrativas autenticadas.
  Conservar validaciones SSRF, tamaño, redirecciones y DNS del backend actual.
  No se registran URLs completas, credenciales ni consultas con parámetros.
  Datos sensibles y respaldos se cifran y restringen; la política de retención
  debe acordarse antes de eliminar evidencia.
- `VACUUM`/autovacuum, estadísticas y revisión de índices; archivar o
  particionar auditorías solo si las mediciones lo justifican y sin cambiar
  retención. Verificar límites de conexiones agregados entre instancias.

## 7. Ejemplos de lectura — no ejecutados

Parámetros enlazados. `name_search` se genera con la versión de normalización
del backend; en `$5` el backend escapa `!`, `%` y `_` para `LIKE`. `$6`, `$7`
y `$8` son el último `sort_prefix`, `sort_key` e ID del cursor, todos nulos en
la primera página; el backend rechaza un cursor incompleto. `$2` recibe el grupo geográfico actual,
incluido `__varied__`, y `$3` una categoría o el fallback mostrado en UI.
El estado caducado se filtra como `pending`. El `sort_key` estable para
keyset no garantiza por sí solo el mismo orden que `localeCompare('es')` del
navegador: durante la transición se mantiene la ordenación actual del cliente
y se exige una prueba de equivalencia de colación antes de delegarla al
servidor.

```sql
WITH visible AS (
  SELECT s.*,
    CASE WHEN s.status = 'active' AND s.status_valid_until <= statement_timestamp()
      THEN 'pending' ELSE s.status END AS effective_status
  FROM stations AS s
)
SELECT s.id, s.kind, s.name, s.country, s.category, s.logo_url,
       s.effective_status AS status
FROM visible AS s
WHERE s.kind = $1
  AND s.enabled = true
  AND ($2::text IS NULL OR s.geography_key = $2)
  AND ($3::text IS NULL OR
    EXISTS (SELECT 1 FROM station_categories AS c
            WHERE c.station_id = s.id AND c.category = $3)
    OR (NOT EXISTS (SELECT 1 FROM station_categories AS c WHERE c.station_id = s.id)
        AND COALESCE(NULLIF(s.group_name, ''), 'Sin categoría') = $3))
  AND ($4::text IS NULL OR s.effective_status = $4)
  AND ($5::text IS NULL OR s.name_search LIKE '%' || $5 || '%' ESCAPE '!')
  AND ($6::bytea IS NULL OR
       (s.sort_prefix, s.sort_key, s.id) > ($6::bytea, $7::bytea, $8::uuid))
ORDER BY s.sort_prefix, s.sort_key, s.id
LIMIT $9;
```

Para compatibilidad con selección de fuentes, la API añade un `EXISTS` sobre
`station_sources` y filtra las alternativas por su propia procedencia. Un
array vacío tiene semántica explícita de «ninguna fuente», no «todas». Esta
consulta devuelve una sola alternativa habilitada de la estación seleccionada;
`$2` es un `uuid[]` de fuentes seleccionadas:

```sql
SELECT u.original_url, ss.preference_order, ss.is_primary
FROM station_streams AS ss
JOIN stream_urls AS u ON u.id = ss.stream_url_id
WHERE ss.station_id = $1
  AND ss.enabled = true
  AND EXISTS (
    SELECT 1 FROM station_stream_provenance AS p
    WHERE p.station_id = ss.station_id
      AND p.stream_url_id = ss.stream_url_id
      AND p.source_id = ANY($2::uuid[])
  )
ORDER BY ss.preference_order, ss.stream_url_id
LIMIT 1;
```

Si una URL solo tiene procedencia declarada pero no entrada original, su
vínculo de procedencia permite conservar la conducta existente sin inventar
una entrada. La respuesta pública muestra `pending` honestamente; la
habilitación no convierte un candidato en activo. URLs solo se entregan donde
el reproductor las necesita y según las políticas existentes.

Ejemplo de trazabilidad de un evento; las uniones repiten las columnas
relacionales y no leen identidad desde metadatos:

```sql
SELECT e.id, e.station_id, e.stream_url_id, e.to_status,
       p.id AS observation_id, p.attempt_id, p.revision,
       a.id AS authorization_id, a.coverage, a.decision,
       r.id AS technical_result_id
FROM station_status_events AS e
LEFT JOIN playback_observations AS p
  ON (p.id, p.station_id, p.stream_url_id) =
     (e.playback_observation_id, e.station_id, e.stream_url_id)
LEFT JOIN authorization_assessments AS a
  ON (a.id, a.station_id, a.coverage) =
     (e.authorization_assessment_id, e.station_id, e.authorization_coverage)
 AND (a.coverage = 'station' OR a.stream_url_id = e.stream_url_id)
LEFT JOIN audit_results AS r
  ON (r.id, r.stream_url_id) = (e.audit_result_id, e.stream_url_id)
WHERE e.station_id = $1
ORDER BY e.occurred_at DESC, e.id DESC
LIMIT $2;
```

## 8. Correspondencia con los datos actuales

| Actual | Destino |
|---|---|
| `live-tv.json` / `radio.json` `records[].id`, `type` | `stations` e ID textual en `station_identifiers`; TV/radio separados |
| `name`, `country`, `category`, `logo`, `language`, `epgId` | Campos de `stations`; valores originales en `import_records` |
| `originalName`, `source.id`, `source.originalId`, `provenance[]` | `provenance_claims` y `station_sources`; `source_entries` solo si existe entrada original |
| `streamUrl`, `streamAlternatives[]` | `stream_urls`, `station_streams`, `station_stream_provenance`; el primer elemento actual puede repetir la principal y no cuenta como alternativa adicional |
| `status`, `enabled`, fechas, fallos y `playbackVerified` | Declaración histórica en `import_records`; una observación solo se crea si se identifican y verifican estación, URL y evidencia |
| `licenseVerified`, `redistributionAllowed` | Declaraciones históricas; no se convierten por sí solas en autorización demostrada |
| `metadata`, `history` | `import_records`, metadatos acotados y eventos históricos atribuibles, sin inventar actor o fecha |
| Fuentes registradas y locales | `sources`, aliases/IDs originales y configuración; la deshabilitación se conserva |
| SQLite de auditoría | `historical_batches`, `url_fingerprints`, entradas y resultados que realmente existan; hashes sin URL quedan sin asociar |
| Preferencias y disponibilidad de navegador | Respaldos por origen; conciliación explícita. Preferencias personales no se publican como hechos globales |

Los lectores actuales de importación pueden reiniciar estado y evidencia:
la futura migración debe leer los archivos originales o respaldos validados
sin pasar por esa ruta destructiva. Si no hay evidencia de URL o de una
asociación concreta, no se crea.

## 9. Migración futura y reversión — no ejecutadas

1. Respaldar JSON originales y SQLite en copias cifradas verificadas; probar
   restauración. Respaldar también versión de código y configuración sin
   publicar secretos.
2. Exportar localStorage de cada navegador del propietario con el procedimiento
   existente; conservar origen y respaldos separados, sin fusionar todavía.
3. Inventariar fuentes e IDs de todos los orígenes; plan de conciliación
   revisable con conflictos, precedencias y decisiones del propietario.
4. Tras nueva aprobación, preparar migraciones versionadas en base aislada,
   incluidas las claves compuestas y los `CHECK` de reproducción; crear fuentes,
   capturas reales y procedencias sin inventar hechos. Importar placeholders
   incompletos solo con campos conocidos.
5. Importar estaciones y todas sus URLs y alternativas con IDs estables;
   ejecutar staging e importación idempotentes con publicación atómica.
6. Importar únicamente auditorías disponibles, manteniendo hashes huérfanos y
   fechas desconocidas. Mantener afirmaciones antiguas de reproducción sin
   estación/URL verificadas como evidencia histórica sin atribuir; no
   reinterpretar HTTP como reproducción ni fabricar intentos.
7. Comparar por origen y en conjunto: 139/290, habilitación y `pending`, 20
   alternativas adicionales, 225/867 declaraciones, IDs, atributos,
   procedencias y resultados. Contar diferencias de fusión explícitamente;
   comparar campos, no solo totales. No sumar hashes históricos a URLs reales
   como si fueran direcciones recuperadas.
8. Ensayar APIs, reproductores, paginación, fuentes y controles de acceso en
   entorno aislado. Ejecutar doble lectura y comparar sin publicar diferencias.
   Cambiar mediante bandera con ventana de corte y reconciliación final de
   escrituras; no permitir dos fuentes de escritura divergentes.
9. En reversión, detener escrituras nuevas, exportar cambios posteriores al
   corte, incluidas todas las revisiones de observación y sus relaciones;
   restaurar la versión anterior y sus respaldos, y reconciliar explícitamente
   esos cambios. La simple restauración de JSON antiguo perdería escrituras
   posteriores y su atribución. No borrar las observaciones para adaptar la
   versión antigua; conservar evidencia y practicar la recuperación.

## 10. Riesgos y pruebas propuestas

**Riesgos pendientes:** nombres reales y acceso Neon no verificados;
`pg_trgm` y permisos de roles aún por comprobar; umbrales de reproducción y
persistencia sin aprobación; fuentes e identificadores históricos ambiguos;
URLs largas, privadas o con parámetros significativos; hashes históricos sin
algoritmo/URL demostrables; datos locales de otros navegadores inaccesibles;
API actual basada en IDs de URL y estado local; doble escritura y cargas
serverless; retención y derechos no definidos.

Pruebas futuras en una base aislada:

1. Reimportar dos veces y en paralelo el mismo archivo: mismos IDs, sin
   duplicar asociaciones, resultados ni efectos visibles.
2. Importar URL largas, query strings diferentes, colisiones de digest
   simuladas, IDs repetidos y nombres iguales: preservación y conflictos sin
   fusiones falsas.
3. Importar una fuente mixta con TV, radio y contenido ambiguo; actualizarla
   con entradas ausentes y simular descarga parcial. No borrar, deshabilitar
   ni mezclar tipos.
4. Recuperar las 20 alternativas adicionales y todas las procedencias;
   comprobar FKs cruzadas y rechazo de dos principales o de una procedencia
   atribuida a otra estación/fuente.
5. Comprobar `pending`, `active`, `inactive`, caducidad y revocación con
   política de prueba; HTTP 200/206 no activa y audio audible requiere
   evidencia humana. Habilitar/deshabilitar no cambia el estado técnico.
6. Interrumpir staging, publicación, entrega de outbox y leases; verificar
   rollback, reanudación, idempotencia y ausencia de trabajo perdido.
7. Migrar un hash histórico sin URL: conserva evidencia, queda bloqueado y no
   genera reproducción ni URL inventada.
8. Comparar contratos de API, IDs, filtros, búsqueda, paginación, selección de
   fuente y ambos reproductores; comprobar permisos administrativos y acceso
   público sin cuentas. Probar restauración y reversión completa.
9. Con dos estaciones que comparten una URL, registrar dos intentos distintos;
   rechazar una observación o autorización de una estación en el evento de la
   otra, una URL distinta en la misma estación y los intentos de omitir URL
   mediante `NULL`. Permitir una comprobación técnica sin estación.
10. Probar reentregas idénticas y conflictivas, asignación concurrente de
    revisiones, revisión humana tardía y preservación de la evidencia previa.

El contrato de diseño limitado en
[`postgresql-playback-contract.json`](./postgresql-playback-contract.json) y
sus pruebas en [`postgresqlPlaybackDesign.test.cjs`](../tests/postgresqlPlaybackDesign.test.cjs)
ejercitan claves y `CHECK` sobre datos sintéticos **sin ejecutar SQL**. No son
una implementación de PostgreSQL ni prueban sus restricciones reales. Las
pruebas SQL posteriores comprueban estos casos en la base local con datos
sintéticos revertidos.

La migración local crea las tablas y prueba las restricciones con datos
sintéticos revertidos. No se han importado registros ni conectado los
repositorios de la aplicación. Las pruebas concurrentes cubren la
serialización de URL con rollback y la secuencia estación-intento-revocación
mediante SQL directo y repositorios desconectados en esquemas sintéticos
aislados y eliminados. Se han probado permisos de roles sin inicio de sesión.
La matriz de permisos, las limitaciones del staging y los requisitos de
publicación y recuperación futuros están en
[`postgresql.md`](./postgresql.md). Aún no están implementadas la publicación
transaccional ni la conciliación contra estaciones existentes; no hay
importación real ni conexión de la aplicación.
