import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { closePostgresPools, postgresPool } from '../src/backend/integrations/postgres';
import { CatalogImportRepository } from '../src/backend/persistence/catalogImportRepository';
import { prepareCatalog } from '../src/backend/persistence/catalogReconciliation';
import { CatalogStagingError } from '../src/backend/persistence/catalogStagingRepository';
import { CatalogRecordsRepository } from '../src/backend/persistence/catalogRecordsRepository';

async function main(): Promise<void> {
  if (process.env.M3UA_DB_ENV !== 'local' || process.env.VERCEL_ENV || process.env.NODE_ENV === 'production') {
    throw new Error('Destino no autorizado.');
  }
  const sql = postgresPool();
  const repository = new CatalogImportRepository(sql);
  const administrativeRecords = await new CatalogRecordsRepository(sql).listImported();
  for (const path of ['data/live-tv.json', 'data/radio.json']) {
    const bytes = await readFile(path);
    const plan = prepareCatalog(bytes);
    const [artifact] = await sql<{ id: string; original_bytes: Uint8Array }[]>`
      SELECT i.id,a.original_bytes FROM imports i JOIN sources s ON s.id=i.source_id
      JOIN import_artifacts a ON a.import_id=i.id
      WHERE s.legacy_key=${`m3ua:original-json:${plan.kind}`} AND i.state='committed'`;
    assert.ok(artifact && Buffer.from(artifact.original_bytes).equals(bytes));
    const first = await repository.import(bytes);
    const second = await repository.import(bytes);
    assert.equal(first.created, false);
    assert.equal(second.created, false);
    assert.equal(second.count, plan.records.length);
    await assert.rejects(repository.import(Buffer.concat([bytes, Buffer.from('\n')])), CatalogStagingError);
    const rows = await sql<{ ordinal: number; payload: unknown; station_id: string; status: string;
      enabled: boolean; name: string; country: string | null; category: string | null; language: string | null;
      logo_url: string | null; epg_id: string | null; identifier: string; outcome: string }[]>`
      SELECT r.ordinal::integer,r.payload,r.station_id,r.outcome,s.status,s.enabled,s.name,s.country,s.category,
        s.language,s.logo_url,s.epg_id,si.identifier
      FROM import_records r JOIN stations s ON s.id=r.station_id
      JOIN station_identifiers si ON si.station_id=s.id AND si.identity_kind='legacy_id'
        AND si.namespace=${`original-json:${plan.kind}`}
      WHERE r.import_id=${artifact.id} ORDER BY r.ordinal`;
    assert.equal(rows.length, plan.records.length);
    const listed = administrativeRecords.filter(record => record.type === (plan.kind === 'tv' ? 'live_tv' : 'radio'));
    assert.equal(listed.length, plan.records.length);
    assert.ok(listed.every(record => !record.enabled && record.status === 'pending'));
    const alternatives = await sql<{ station_id: string; original_url: string; preference_order: number;
      is_primary: boolean; enabled: boolean; source_key: string }[]>`
      SELECT ss.station_id,u.original_url,ss.preference_order,ss.is_primary,ss.enabled,src.legacy_key AS source_key
      FROM station_streams ss JOIN stream_urls u ON u.id=ss.stream_url_id
      JOIN station_stream_provenance p ON p.station_id=ss.station_id AND p.stream_url_id=ss.stream_url_id
      JOIN sources src ON src.id=p.source_id JOIN import_records r ON r.station_id=ss.station_id
      WHERE r.import_id=${artifact.id}`;
    const claims = await sql<{ station_id: string; original_id: string | null; claim_ordinal: number; source_key: string }[]>`
      SELECT p.station_id,p.original_id,p.claim_ordinal,src.legacy_key AS source_key
      FROM provenance_claims p JOIN sources src ON src.id=p.source_id JOIN import_records r ON r.id=p.import_record_id
      WHERE r.import_id=${artifact.id}`;
    for (const record of plan.records) {
      const row = rows[record.ordinal];
      assert.deepEqual(row.payload, record.original);
      assert.equal(row.identifier, record.legacyId);
      assert.equal(row.name, record.name);
      assert.equal(row.country, record.country);
      assert.equal(row.category, record.group);
      assert.equal(row.status, 'pending');
      assert.equal(row.enabled, false);
      assert.ok(row.outcome === 'accepted' || row.outcome === 'pending');
      const actualAlternatives = alternatives.filter(item => item.station_id === row.station_id)
        .map(item => JSON.stringify([item.original_url, item.preference_order, item.is_primary, item.enabled, item.source_key])).sort();
      const expectedAlternatives = record.alternatives.flatMap((item, index) => [...new Set(item.sourceIds)]
        .map(key => JSON.stringify([item.url, index, index === 0, false, key]))).sort();
      assert.deepEqual(actualAlternatives, expectedAlternatives);
      const actualClaims = claims.filter(item => item.station_id === row.station_id)
        .map(item => JSON.stringify([item.claim_ordinal, item.source_key, item.original_id])).sort();
      const expectedClaims = [record.primarySource, ...record.provenance]
        .map((item, index) => JSON.stringify([index, item.sourceId, item.originalId])).sort();
      assert.deepEqual(actualClaims, expectedClaims);
    }
    console.log(`${plan.kind}: ${rows.length} registros, respaldo, alternativas y procedencias verificados; repetición idempotente.`);
  }
}

main().catch(() => {
  console.error('Falló la verificación de importación PostgreSQL; no se muestran datos privados.');
  process.exitCode = 1;
}).finally(async () => {
  try { await closePostgresPools(); }
  catch { console.error('No se pudieron cerrar las conexiones PostgreSQL.'); process.exitCode = 1; }
});
