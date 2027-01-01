# Preparación independiente de listas

Herramientas locales con Python 3 y biblioteca estándar. El capturador descarga
listas y la recuperación descrita abajo realiza comprobaciones acotadas de
transmisiones. La exportación opcional puede copiar el inventario a un esquema
privado del PostgreSQL local. Ninguna herramienta escribe en la aplicación,
Redis ni las fuentes originales.

El sistema de archivos de este proyecto puede no respetar permisos Unix. Por
eso **las copias, análisis, listas y cuarentena no se escriben en este
directorio**. Se exige un directorio de trabajo externo, privado, propiedad del
usuario y sin acceso de grupo u otros. Allí se crea la estructura `input/`,
`analysis/`, `cleaned/`, `categories/{tv,radio,unclassified}/`, `quarantine/`
y `reports/`. Todos sus archivos deben tratarse como privados.
Si una base tiene un WAL no vacío, primero debe obtenerse una copia consistente;
la herramienta se detiene para evitar respaldos incompletos.

## Configuración de fuentes

`.env` reúne las direcciones públicas y los estados del registro existente;
`.env.example` contiene las mismas variables con direcciones vacías. Las
variables del proceso tienen prioridad sobre el archivo. Consulta los estados
sin mostrar direcciones ni realizar solicitudes:

```sh
python3 data-cleaning/scripts/source_config.py
```

El lector admite `--env-file` para utilizar otro archivo y su función
`load_config` devuelve las direcciones y estados a herramientas locales.
Utiliza asignaciones `NOMBRE=valor`, comillas para valores con espacios y
`true` o `false` para los estados; no evalúa expresiones de shell.

`TV_M3U_PATH` y `RADIO_M3U_PATH` representan archivos locales independientes,
no URL remotas. Se dejan vacíos porque el directorio del proyecto puede ser
compartido: proporciónalos mediante un entorno privado o un archivo privado
externo. Las rutas de las dos copias originales son relativas a la raíz del
proyecto. No se deben incluir contraseñas, tokens ni URL con credenciales en
`.env` ni en `.env.example`.

Los estados de `manual`, `cinema` y `raiseryt` preservan el registro original.
El registro general no contiene sus URL; las de Cinema y RaiserYT se localizaron
en la configuración existente del backend y se conservan solo para capturas
privadas, no para reproducción. Los tres recursos adicionales de auditoría no tenían
estado de activación en ese registro. Estos ajustes son un inventario local:
no modifican la aplicación, no habilitan reproducción y **no cambian los
parámetros ni las entradas de reconstrucción existentes**, que siguen usando
copias locales y argumentos explícitos. El registro de la aplicación conserva
sus URL originales por estar fuera de `data-cleaning/`.

## Captura de fuentes originales

`scripts/fetch_sources.py` guarda respuestas sin modificarlas y crea
`manifest.json` después de cada operación. El destino físico debe ser un
directorio privado fuera del proyecto; `data/raw/sources/` puede ser un enlace
a ese directorio. No se deben copiar los resultados a un volumen compartido:
pueden contener direcciones con credenciales.

```sh
python3 data-cleaning/scripts/fetch_sources.py \
  --output data-cleaning/data/raw/sources \
  --inventory /ruta/privada/analysis/source_inventory.json --all
```

`--all` captura también fuentes desactivadas sin cambiar sus estados.
El inventario opcional permite copiar las fuentes históricas verificadas y
extraer capturas de las bases originales; el manifiesto conserva su
procedencia, resultado anterior y huellas. Las respuestas HTTP que no son
listas se guardan aparte, sin presentarlas como M3U. Las revisiones fijadas
de Cinema y RaiserYT se comprueban por su huella; no se reproducen.

Al repetir el comando se verifican y reutilizan capturas válidas. Las esperas
por HTTP 429/503 quedan registradas y se respetan al reanudar; otros errores
pueden reintentarse explícitamente con `--retry-failed`. Las fuentes sin URL,
los errores HTTP y las respuestas no válidas requieren la intervención
indicada en el manifiesto. Las coincidencias de contenido se registran sin
eliminar copias ni confundir los identificadores de origen.

## Conciliación para la importación

Para comprobar todas las capturas contra el inventario histórico original y
preparar un índice privado, sin iniciar la limpieza ni importar datos:

```sh
python3 data-cleaning/scripts/prepare_import.py \
  --output data-cleaning/data/raw/sources \
  --inventory /ruta/privada/analysis/source_inventory.json
```

`import-plan.json` contiene las fuentes y su estado, las listas disponibles
por identificador y huella, todas las procedencias, las copias históricas y
las respuestas excluidas. Se cotejan tamaños y SHA-256, las entradas de las
bases de capturas, los JSON, las bases SQLite y las dos listas locales.
Versiones iguales de la misma fuente comparten entrada conservando sus
procedencias; fuentes distintas permanecen separadas aunque su contenido
coincida. Las listas VOD llevan su ámbito separado y no habilitan reproducción.

Un importador local puede usar `iter_verified_inputs` de
`scripts/prepare_import.py`: entrega metadatos y bytes originales, verifica
las huellas y rechaza el índice si el manifiesto de captura cambió.

## Importación del inventario

Para importar el índice en un directorio privado nuevo y vacío, sin consultar
la red ni modificar los archivos de origen:

```sh
mkdir -m 700 /ruta/privada/m3ua-inventario
python3 data-cleaning/scripts/clean.py import --project "$PWD" \
  --sources data-cleaning/data/raw/sources --output /ruta/privada/m3ua-inventario
```

`inventory.sqlite` conserva cada aparición con su fuente, versión, línea,
metadatos originales, ámbito y evidencia. `source_inputs` guarda todas las
procedencias del índice. Las URL se comparan por escritura exacta en
`exact_urls`; no se fusionan por nombre, logo ni parámetros. Las tablas
`historical_records` y `reference_records` conservan registros históricos
aislados y sus tablas de procedencia relacionan cada copia. Las coincidencias
de hashes históricos son candidatas, no una identidad demostrada.

Las apariciones VOD permanecen separadas en `vod_details`; las temporadas y
episodios solo se anotan si constan en sus metadatos o títulos. Los grupos
de canales explícitos en listas VOD se tratan como directo provisional.
No se habilita reproducción VOD. La importación no comprueba disponibilidad,
ni ejecuta la clasificación y recuperación completa de las fases posteriores.
Las fuentes no disponibles figuran en `summary.json`; sus ausencias no borran
las demás entradas. Las salidas contienen URL privadas y no deben publicarse.

El comando `import` no sustituye los comandos anteriores `dry-run` y `apply`;
estos no consumen automáticamente el índice. La salida se crea en una base
nueva y no sobrescribe una importación existente.

## Clasificación sin activar ni probar reproducción

Para clasificar todo el inventario importado, utilizar las observaciones
técnicas previas y buscar candidatos para los hashes históricos:

```sh
mkdir -m 700 /ruta/privada/m3ua-clasificado
python3 data-cleaning/scripts/clean.py classify --project "$PWD" \
  --sources data-cleaning/data/raw/sources \
  --inventory /ruta/privada/m3ua-inventario/inventory.sqlite \
  --previous /ruta/privada/m3ua-recuperacion \
  --output /ruta/privada/m3ua-clasificado
```

La salida contiene `classified.sqlite`, listas privadas TV y radio en M3U y
JSON, VOD en JSON, cuarentenas, candidatos y resumen conciliado. La base
conserva el inventario y los registros históricos; cada aparición tiene una
relación en `stage3_members`. Las coincidencias de URLs normalizadas y los
identificadores compartidos se informan como candidatos sin fusionarlos.
Solo se aplican observaciones que puedan vincularse a la URL exacta solicitada
en la comprobación histórica. Los hashes históricos solo producen candidatos,
no una afirmación de cuál fue la URL original.

El proceso es local, no consulta streams ni activa canales. Incluso cuando
una pista o manifiesto anterior aporta evidencia de tipo, las salidas indican
que la reproducción no se probó en esta etapa. Las fuentes sin tipo suficiente
y los registros con URL inválida o ausente permanecen en sus respectivas
cuarentenas. Los M3U y JSON son privados y pueden contener credenciales.

## Recuperación profunda reanudable

Para investigar la cuarentena de clasificación sin modificar la salida anterior:

```sh
mkdir -m 700 /ruta/privada/m3ua-recuperacion-profunda
python3 data-cleaning/scripts/deep_recovery.py --project "$PWD" \
  --stage3 /ruta/privada/m3ua-clasificado/classified.sqlite \
  --previous /ruta/privada/m3ua-recuperacion \
  --output /ruta/privada/m3ua-recuperacion-profunda
```

La herramienta reutiliza las observaciones históricas, comprueba los destinos
seguros sin intentos previos y reintenta una sola vez errores transitorios sin
respuesta de más de dos horas. También examina un máximo de seis peticiones de
variantes HLS en manifiestos antiguos accesibles pero no concluyentes, evitando
las ramas protegidas. No vuelve a consultar resultados concluyentes ni
solicita direcciones con parámetros o indicios de credenciales. Las esperas por
servidor se guardan en `checks.sqlite`; ante 401 o 403 se aplazan las demás URL
del servidor durante 24 horas, y ante 429 o 503 se respeta la espera registrada.
Si quedan destinos aplazados, ejecutar el mismo comando después de la espera
reanuda el trabajo sin repetir las comprobaciones guardadas. Se rechazan entradas
que hayan cambiado desde el primer intento.

La salida contiene una copia conciliada de la base, listas privadas TV y radio,
VOD, cuarentenas y resumen. Se conserva cada aparición y las fuentes con URL
distintas permanecen separadas. Un manifiesto o una muestra pueden aportar
evidencia de tipo, pero no constituyen una prueba de reproducción ni activan
canales. Las salidas pueden contener credenciales y no deben publicarse.

## Exportación y conciliación local de la etapa 4

`scripts/postgres_stage4.py` copia el inventario a un esquema privado aislado
del contenedor local `m3ua-postgres`, comprueba la identidad del servidor y
requiere un respaldo privado de `pg_dump` que pueda leer `pg_restore --list`.
No modifica las tablas públicas ni activa canales. Las tablas del esquema
contienen el ordinal y los datos JSON originales; `stage4_assessments` añade
la evaluación de modalidad. Se cotejan cantidades y SHA-256 por tabla, así como
las relaciones entre apariciones, grupos y procedencias. No se conceden permisos
a `PUBLIC`. Si la transacción se confirmó pero faltó el informe de conciliación,
`--verify-existing` permite verificarla sin volver a importar ni sobrescribir.

Con el informe PostgreSQL disponible, se generan las listas y archivos privados:

```sh
mkdir -m 700 /ruta/privada/m3ua-entrega
python3 data-cleaning/scripts/export_stage4.py --project "$PWD" \
  --database /ruta/privada/m3ua-recuperacion-profunda/classified.sqlite \
  --postgres-summary /ruta/privada/m3ua-postgres/postgres_summary.json \
  --output /ruta/privada/m3ua-entrega
```

Los archivos se generan en `final/`, con permisos privados. El JSON maestro
incluye todas las tablas del inventario y los candidatos de alternativas; estos
no se fusionan automáticamente. Los CSV anteponen un apóstrofo a celdas que
podrían interpretarse como fórmulas. Una mención explícita de «24/7» solo
produce una modalidad *candidata*: no demuestra continuidad. Los contenidos
VOD permanecen separados y todos los registros se mantienen pendientes de prueba
y autorización. Las comprobaciones aplazadas y las clasificaciones insuficientes
siguen siendo pendientes, aunque las exportaciones se hayan generado.

```sh
mkdir -m 700 /ruta/privada/m3ua-cleaning
python3 data-cleaning/scripts/clean.py dry-run \
  --project "$PWD" --history /ruta/privada/historicos
python3 data-cleaning/scripts/clean.py apply \
  --project "$PWD" --history /ruta/privada/historicos \
  --output /ruta/privada/m3ua-cleaning
python3 -m unittest discover -s data-cleaning/tests -v
```

`--history` es opcional y debe señalar el directorio de las capturas locales.
No se descargan fuentes. Se procesan las capturas distintas verificables de
staging y de sus respaldos, sin sumar versiones idénticas de la misma fuente.
Si una captura fallida conserva entradas M3U y su huella coincide, se procesan
como parciales. Las copias originales quedan en `input/`.
Los JSON reducidos de TV y radio y sus alternativas se registran en
`analysis/reduced-references.json` como referencias históricas aisladas: no
imponen clasificaciones ni se incorporan automáticamente a las listas.
El inventario antiguo guarda algunas URL solo como hashes. Las apariciones con
hash no recuperable quedan en cuarentena estructural; no se inventa una URL.
`analysis/historical-occurrences.json` registra relaciones candidatas de la
historia con las apariciones de staging sin afirmar identidad de estaciones.

Cada aparición tiene un identificador de trazabilidad generado por el proceso,
distinto del identificador original. Las listas TV y radio consolidan únicamente
registros originales idénticos con metadatos de clasificación compatibles.
`cleaned/records.json` conserva las apariciones y `reports/traceability.json`
relaciona cada una con su registro consolidado. No se fusionan estaciones:
las coincidencias por nombre y URL son indicios. Las apariciones
sin nombre o URL HTTP(S) sintácticamente válida van a cuarentena. Los datos
opcionales ausentes se señalan, sin inventarlos. Las salidas M3U de cuarentena
usan comentarios para las direcciones ausentes; JSON conserva el original.
La clasificación dudosa permanece en `quarantine/quarantine_classification.json`;
los errores estructurales están en `quarantine/quarantine_structural.json`.
Los tipos deducidos de fuentes y grupos son provisionales. Coincidencias exactas
de URL pueden propagar tipo si no hay contradicciones, sin fusionar estaciones.
Un nombre con «radio» combinado con un endpoint de radio o extensión de audio
aporta una hipótesis provisional; ninguno de esos indicadores confirma pistas.
Las extensiones no confirman tipo. Solo pistas examinadas permiten marcar
clasificación confirmada; las comprobaciones actuales no analizan códecs ni
pistas. `reports/classification_evidence.json` conserva la justificación.
Las fuentes dedicadas y extensiones se definen en `config/classification.json`;
el resumen guarda la huella SHA-256 de esa configuración.
La disponibilidad usa comprobaciones históricas cuando existe coincidencia
exacta de URL; los demás casos quedan sin verificar. No implica reproducción.

Para obtener evidencia adicional de forma limitada y secuencial, después de un
primer `apply` se puede muestrear un máximo de 100 dominios distintos. No se
siguen redirecciones ni se accede a destinos de IP no pública. Las URL con
parámetros o señales de credenciales se procesan sin cambios fuera de línea,
pero se excluyen del muestreo de red para no transmitir información sensible:

```sh
python3 data-cleaning/scripts/probe.py --project "$PWD" \
  --input /ruta/privada/m3ua-cleaning/cleaned/records.json \
  --output /ruta/privada/m3ua-cleaning/probe.json --limit 8
python3 data-cleaning/scripts/clean.py apply --project "$PWD" \
  --history /ruta/privada/historicos --output /ruta/privada/m3ua-cleaning \
  --checks /ruta/privada/m3ua-cleaning/probe.json
```

La fecha y resultado de cada muestra se guardan mediante el hash de la URL.
Un resultado HTTP o un tipo de contenido no confirma ni reproducción ni pistas.
La evidencia es una entrada fija: repetir `apply` con el mismo archivo produce
los mismos resultados. El muestreo es explícito y nunca se ejecuta en `dry-run`.
Los informes agregados no
incluyen valores originales; `reports/exclusions.json` y la trazabilidad sí los
contienen y, como todas las salidas, permanecen privados.

La herramienta no comprueba reproducción, actividad ni autorización. El conteo
de URL distintas o identificadores no equivale al de estaciones únicas.

## Consolidación posterior por URL

El primer proceso conserva las apariciones originales. Para generar listas
con una transmisión por URL, utiliza sus resultados privados como entrada y
una carpeta privada nueva para la salida:

```sh
mkdir -m 700 /ruta/privada/m3ua-por-url
python3 data-cleaning/scripts/consolidate_urls.py \
  --project "$PWD" --previous /ruta/privada/m3ua-cleaning \
  --output /ruta/privada/m3ua-por-url
```

La comparación solo cambia mayúsculas de esquema y dominio ASCII y elimina
puertos predeterminados escritos exactamente como `:80` o `:443`. Mantiene
intactos ruta, parámetros, fragmento y direcciones originales; no se agrupan
por nombre, logo o identificador. No se consultan streams ni se modifican las
copias previas. Antes de procesar se verifican sus huellas y se registran las
huellas de los archivos de entrada.

Los alias y variantes conservan referencias a sus apariciones en
`traceability/appearances.json`; `traceability/url-comparison.json` explica
cada comparación. Si hay varias variantes de nombre, logo u otros metadatos,
el campo resuelto queda vacío y `presentation` conserva una variante
determinista únicamente para mostrar en el M3U; no declara que sea la correcta.
Cuando hay señales de TV y radio contradictorias sin
evidencia técnica concluyente, la URL completa queda en cuarentena de
clasificación. Las apariciones estructuralmente inválidas permanecen en su
propia cuarentena, incluso si comparten URL con una transmisión clasificada.
Las referencias reducidas siguen aisladas.

## Recuperación privada y reanudable

`recover.py` parte de la consolidación por URL anterior, verifica las huellas
de las copias privadas y busca coincidencias de SHA-256 para los registros
históricos que solo conservan un hash. La auditoría histórica normalizaba con
`new URL` de Node.js, que también debe estar disponible; las coincidencias se
conservan como candidatas porque no demuestran la escritura original. No
reconstruye direcciones desconocidas. Todos los resultados, incluidas las listas M3U y JSON, contienen
datos potencialmente sensibles y deben permanecer en un directorio privado,
fuera del repositorio y de cualquier sitio público.
La búsqueda examina también valores JSON decodificados y columnas de las
copias SQLite de solo lectura, además de las cadenas de los archivos.
Una URL válida no queda en cuarentena estructural únicamente por carecer de
nombre; se conserva sin inventarle uno y sigue requiriendo evidencia de tipo.
Las alternativas históricas y referencias reducidas se mantienen aisladas para
revisión: no se fusionan ni se atribuyen automáticamente a una transmisión.

La exportación también crea `inventory/` y `catalog/master_inventory.json`.
El inventario distingue las apariciones originales de las referencias históricas
aisladas e indexa sus alternativas sin añadirlas automáticamente a TV o radio.
Las observaciones anteriores conservan únicamente los campos que realmente se
registraron; no se inventan tiempos, tamaños ni pruebas de reproducción.

```sh
mkdir -m 700 /ruta/privada/m3ua-recuperacion
python3 data-cleaning/scripts/recover.py --project "$PWD" \
  --previous /ruta/privada/m3ua-por-url \
  --output /ruta/privada/m3ua-recuperacion --workers 24
```

El estado privado `checks.sqlite` permite reanudar el mismo comando sin
repetir las comprobaciones guardadas. Se limitan las solicitudes por dominio;
ante HTTP 429 o 503 se respeta `Retry-After`, incluido al reanudar.
Las respuestas consecutivas 429/503 aumentan progresivamente la espera por
origen. Los manifiestos de una versión anterior sin pistas identificadas se
vuelven a consultar una sola vez para examinar sus declaraciones de vídeo,
sin volver a solicitar sus segmentos ni perder los resultados anteriores.
Una respuesta HTTP 429 sin tipo identificado se reintenta una vez tras la
espera; si persiste, conserva esa evidencia y no se presenta como verificada.
se comprueba y fija una IP pública en cada salto de redirección. Las URL con
parámetros, fragmentos o indicios de secretos se analizan solo localmente,
también en las redirecciones y referencias de manifiestos. Los manifiestos
protegidos no se siguen. El análisis multimedia usa `ffprobe` sobre una muestra
acotada; no confirma reproducción completa. Una respuesta HTTP exitosa por sí
sola no clasifica una transmisión. No se declaran como autenticadas las URL
que solo se han excluido preventivamente de la red.

Si es necesario exportar el progreso sin ejecutar nuevas peticiones, usar los
mismos argumentos con `--export-only`. El campo `unprocessed_url_groups` del
informe indica el trabajo aún pendiente; no debe interpretarse una exportación
parcial como recuperación final.
