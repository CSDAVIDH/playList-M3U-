# Fase 4: discrepancia estructural previa a la migración

**Estado:** opción 1 aprobada y esquema inicial aplicado al PostgreSQL local
de M3UA. Las restricciones se han probado en PostgreSQL con datos sintéticos
revertidos. La concurrencia y el orden estación-intento-revocación se
probaron con SQL directo en un esquema sintético aislado y eliminado;
los repositorios futuros aún deben implementar y probar ese orden.

## Evidencia en el diseño aprobado

El diseño de la fase 3 permite que una misma URL pertenezca a varias
estaciones mediante `station_streams`, sin fusionarlas.
`audit_work_items` identifica un trabajo por `(run_id, fingerprint_id)` y
`audit_results` lo identifica por `work_item_id`, pero ninguna de esas tablas
identifica la estación o la relación estación-URL en la que se intentó
reproducir.

Por tanto, el modelo puede conservar una comprobación técnica de la URL,
pero no atribuir de forma referencial una prueba de reproducción del
reproductor a una estación concreta cuando varias comparten esa URL.
`station_status_events` referencia por separado una estación, un resultado
y una evaluación de autorización; sus FK propuestas no garantizan que el
resultado y la autorización correspondan a esa estación.

Esto afecta a la trazabilidad exigida para justificar un estado `active`.
Guardar un identificador en `metadata` no aporta la integridad referencial
necesaria. Al detectar el bloqueo no se habían ejecutado migraciones ni creado
tablas.

## Opciones para revisión

1. Añadir una entidad de observaciones de reproducción por relación
   `(station_id, stream_url_id)`, conservando `audit_results` para
   comprobaciones técnicas de URL. Vincular los eventos de estado a la
   observación y autorización correspondientes, con restricciones que
   garanticen la misma estación.
2. Extender los resultados de auditoría con una relación opcional a
   `(station_id, stream_url_id)` y exigirla para pruebas de reproducción,
   manteniéndola nula para comprobaciones técnicas de URL. Ajustar las claves
   y restricciones para permitir pruebas por estación y validar los eventos
   de estado.

La opción 1 se concretó en el diseño y en la migración local inicial. No
establece umbrales de reproducción ni autoriza activar estaciones.
