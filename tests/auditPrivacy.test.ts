import { strict as assert } from 'node:assert';
import { mkdtempSync, chmodSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { requireAdmin } from '../src/backend/auth/requireAdmin';
import { auditSummaryResponse } from '../src/backend/controllers/admin/audit-summary';
import { POST as check } from '../src/backend/controllers/check';
import { POST as vodCheck } from '../src/backend/controllers/vod/check';
import { parseAuditSummary, readAuditSummary } from '../src/backend/services/auditSummary';
import { GET as summaryRoute } from '../app/api/admin/audit-summary/route';
import { GET as jobsRoute } from '../app/api/admin/tv-jobs/route';
import { POST as retryRoute } from '../app/api/admin/tv-jobs/retry/route';
import { POST as inspectionRoute } from '../app/api/admin/sources/free-codecs/route';
import { POST as checkRoute } from '../app/api/check/route';
import { POST as vodCheckRoute } from '../app/api/vod/check/route';
import { GET as sessionRoute } from '../app/api/admin/session/route';
import { GET as seedsRoute } from '../app/api/admin/individual-seeds/route';
import { GET as stagingRoute, POST as stagingCheckRoute } from '../app/api/admin/staging/route';
import { publicMediaFormat } from '../src/backend/controllers/media-info';
import { initialIndividuals, privateIndividuals, publicIndividuals } from '../src/backend/services/individualSeeds';
import { GET as catalogRoute } from '../app/api/catalog/route';
import { isPublicUrl } from '../src/backend/services/publicUrl';
import { GET as mediaInfoRoute } from '../app/api/media-info/route';
import { POST as sourceImportRoute } from '../app/api/sources/import/route';
import { POST as sourcePlaybackRoute } from '../app/api/sources/playback/route';
import { GET as vodCatalogRoute } from '../app/api/vod/catalog/route';
import { GET as vodMediaRoute } from '../app/api/vod/media/route';
import { GET as vodMetadataRoute } from '../app/api/vod/metadata/route';
import { GET as vodPosterRoute } from '../app/api/vod/poster/route';
import { GET as vodSessionRoute, POST as vodLoginRoute, DELETE as vodLogoutRoute } from '../app/api/vod/session/route';
import { capture, initialize } from '../scripts/audit-source-snapshots';

const summary = {
  version: 1, generatedAt: '2026-12-31T12:00:00.000Z', totalEntries: 3, priorPending: 2,
  mediaType: { tv: 1, radio: 1, undetermined: 1 }, confidence: { high: 1, medium: 1, low: 1 },
  catalogUrlEntries: 1, catalogIdentifierEntries: 1, identifierConflicts: 0, pendingActivity: 3,
} as const;
const request = () => new Request('http://localhost/api/admin/audit-summary');

test('el resumen no se lee sin propietario y falla cerrado si falla la autenticación', async () => {
  let read = false;
  const load = async () => { read = true; return summary; };
  const denied = await auditSummaryResponse(request(), async () => false, load);
  assert.equal(denied.status, 401);
  assert.equal(denied.headers.get('cache-control'), 'no-store');
  assert.equal(read, false);
  const unavailable = await requireAdmin(request(), async () => { throw new Error('fallo sintético'); });
  assert.equal(unavailable?.status, 503);
  assert.equal(read, false);
  const allowed = await auditSummaryResponse(request(), async () => true, load);
  assert.equal(allowed.status, 200);
  assert.deepEqual(await allowed.json(), summary);
  assert.equal(allowed.headers.get('cache-control'), 'no-store');
});

test('las API de comprobación rechazan visitantes antes de comprobar URLs', async () => {
  assert.equal((await check(new Request('http://localhost/api/check', { method: 'POST' }))).status, 401);
  assert.equal((await vodCheck(new Request('http://localhost/api/vod/check', { method: 'POST' }))).status, 401);
});

test('rutas privadas rechazan visitantes y no permiten caché compartida', async () => {
  for (const [handler, path, method] of [
    [summaryRoute, '/api/admin/audit-summary', 'GET'],
    [seedsRoute, '/api/admin/individual-seeds', 'GET'],
    [stagingRoute, '/api/admin/staging', 'GET'],
    [stagingCheckRoute, '/api/admin/staging', 'POST'],
    [jobsRoute, '/api/admin/tv-jobs', 'GET'],
    [retryRoute, '/api/admin/tv-jobs/retry', 'POST'],
    [inspectionRoute, '/api/admin/sources/free-codecs', 'POST'],
    [checkRoute, '/api/check', 'POST'],
    [vodCheckRoute, '/api/vod/check', 'POST'],
    [mediaInfoRoute, '/api/media-info', 'GET'],
    [sourceImportRoute, '/api/sources/import', 'POST'],
    [sourcePlaybackRoute, '/api/sources/playback', 'POST'],
    [vodCatalogRoute, '/api/vod/catalog', 'GET'],
    [vodMediaRoute, '/api/vod/media', 'GET'],
    [vodMetadataRoute, '/api/vod/metadata', 'GET'],
    [vodPosterRoute, '/api/vod/poster', 'GET'],
    [vodSessionRoute, '/api/vod/session', 'GET'],
    [vodLoginRoute, '/api/vod/session', 'POST'],
    [vodLogoutRoute, '/api/vod/session', 'DELETE'],
  ] as const) {
    const response = await handler(new Request(`http://localhost${path}`, { method }));
    assert.ok(response.status === 401 || response.status === 403, `${path}: ${response.status}`);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.match(response.headers.get('vary') || '', /cookie/i);
  }
  const session = await sessionRoute(new Request('http://localhost/api/admin/session'));
  assert.equal(session.headers.get('cache-control'), 'private, no-store');
});

test('la proyección pública omite registros deshabilitados y evidencias históricas', () => {
  const all = initialIndividuals();
  const publicRecords = publicIndividuals();
  const privateRecords = privateIndividuals();
  assert.ok(all.some(record => !record.enabled));
  assert.ok(privateRecords.some(record => record.lastChecked !== null));
  assert.ok(publicRecords.every(record => Object.keys(record).sort().join(',') ===
    'category,country,language,logo,name,streamUrl,type'));
  assert.ok(all.filter(record => !record.enabled).every(record =>
    !publicRecords.some(visible => visible.name === record.name && visible.streamUrl === record.streamUrl)));
  assert.ok(publicRecords.every(record => isPublicUrl(record.streamUrl) && (!record.logo || isPublicUrl(record.logo))));
});

test('no publica direcciones con credenciales, parámetros, fragmentos o rutas sensibles', () => {
  assert.equal(isPublicUrl('https://example.invalid/live/channel.m3u8'), true);
  for (const url of [
    'https://user:password@example.invalid/live',
    'https://example.invalid/live?token=redacted',
    'https://example.invalid/live?mp=opaque',
    'https://example.invalid/live#secret',
    'https://example.invalid/%74oken/redacted',
    'https://example.invalid/api-key/redacted',
    'not a url',
  ]) assert.equal(isPublicUrl(url), false);
});

test('el catálogo público no transmite procedencias ni estados de importación', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'm3ua-public-source-'));
  const path = join(directory, 'sources.sqlite');
  const previous = process.env.M3UA_SOURCE_STAGING_FILE;
  const db = new DatabaseSync(path);
  const history = new DatabaseSync(':memory:');
  try {
    chmodSync(path, 0o600);
    initialize(db);
    history.exec('CREATE TABLE sources (id TEXT PRIMARY KEY, content_hash TEXT)');
    db.exec("INSERT INTO sources VALUES ('tdt-tv','TV',NULL,'tv','live',1,NULL)");
    const source = { id: 'tdt-tv', name: 'TV', url: 'https://example.invalid/list',
      kind: 'tv', scope: 'live', enabled: true };
    const bytes = Buffer.from('#EXTM3U\n#EXTINF:-1,Canal\nhttps://example.invalid/tv\n' +
      '#EXTINF:-1,Privado\nhttps://example.invalid/tv?token=redacted\n');
    await capture(db, history, source, new Set(), false, false, async target => ({ status: 200, url: target, body: bytes }));
    process.env.M3UA_SOURCE_STAGING_FILE = path;
    const response = await catalogRoute(new Request('http://localhost/api/catalog'));
    assert.equal(response.status, 200);
    const body = await response.json() as Array<Record<string, unknown>>;
    assert.equal(body.length, 1);
    assert.ok(body.every(channel => Object.keys(channel).sort().join(',') ===
      'category,country,language,logo,name,streamUrl,type'));
    assert.equal(body[0].streamUrl, 'https://example.invalid/tv');
  } finally {
    db.close();
    history.close();
    if (previous === undefined) delete process.env.M3UA_SOURCE_STAGING_FILE;
    else process.env.M3UA_SOURCE_STAGING_FILE = previous;
    rmSync(directory, { recursive: true, force: true });
  }
});

test('la proyección pública de formato no incluye MIME ni estado del origen', () => {
  assert.deepEqual(publicMediaFormat(Buffer.from('#EXTM3U\n'), 'application/vnd.apple.mpegurl'), { type: 'hls' });
  assert.deepEqual(publicMediaFormat(Buffer.from('<html>'), 'text/html'), { type: 'unknown' });
});

test('solo acepta resumen agregado coherente sin campos adicionales', () => {
  assert.deepEqual(parseAuditSummary(summary), summary);
  assert.throws(() => parseAuditSummary({ ...summary, url: 'https://example.invalid/secret' }));
  assert.throws(() => parseAuditSummary({ ...summary, totalEntries: 4 }));
});

test('lee solo archivos privados fuera del proyecto y rechaza enlaces simbólicos', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'm3ua-audit-privacy-'));
  const file = join(directory, 'summary.json');
  const link = join(directory, 'link.json');
  const previous = process.env.M3UA_AUDIT_SUMMARY_FILE;
  try {
    writeFileSync(file, JSON.stringify(summary), { mode: 0o600 });
    process.env.M3UA_AUDIT_SUMMARY_FILE = file;
    assert.deepEqual(await readAuditSummary(), summary);
    chmodSync(file, 0o644);
    await assert.rejects(readAuditSummary(), /privado/);
    chmodSync(file, 0o600);
    symlinkSync(file, link);
    process.env.M3UA_AUDIT_SUMMARY_FILE = link;
    await assert.rejects(readAuditSummary());
  } finally {
    if (previous === undefined) delete process.env.M3UA_AUDIT_SUMMARY_FILE;
    else process.env.M3UA_AUDIT_SUMMARY_FILE = previous;
    rmSync(directory, { recursive: true, force: true });
  }
});
