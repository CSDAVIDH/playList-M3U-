import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { detectDigestCollisions, prepareCatalog } from '../src/backend/persistence/catalogReconciliation';

function record(id: string, url: string, overrides: Record<string, unknown> = {}) {
  return {
    id, type: 'live_tv', name: 'Canal Uno', originalName: 'Canal Uno', country: 'CL',
    category: 'Noticias', language: null, logo: null, streamUrl: url, epgId: null,
    source: { id: 'source', originalId: 'original' }, status: 'pending', enabled: true,
    lastChecked: null, lastSuccessfulCheck: null, lastPlayedAt: null, consecutiveFailures: 0,
    consecutiveUnreachableChecks: 0, playbackVerified: false, licenseVerified: false,
    redistributionAllowed: false, metadata: {}, history: [], ...overrides,
  };
}

function catalog(records: unknown[]) {
  return Buffer.from(JSON.stringify({ version: 1, type: 'live_tv', records }));
}

test('preserva alternativas, procedencia y declaraciones originales sin activar', () => {
  const original = record('1', 'https://example.invalid/a?x=1', {
    status: 'active', enabled: false, playbackVerified: true,
    provenance: [{ sourceId: 'otra', originalId: 'id-2' }],
    streamAlternatives: [
      { url: 'https://example.invalid/a?x=1', sourceIds: ['source'] },
      { url: 'https://example.invalid/a?x=2', sourceIds: ['otra'] },
    ],
  });
  const plan = prepareCatalog(catalog([original]));
  assert.equal(plan.kind, 'tv');
  assert.equal(plan.records[0].alternatives.length, 2);
  assert.deepEqual(plan.records[0].primarySource, { sourceId: 'source', originalId: 'original' });
  assert.deepEqual(plan.records[0].provenance, [{ sourceId: 'otra', originalId: 'id-2' }]);
  assert.deepEqual(plan.records[0].original, original);
});

test('identifica conflictos sin fusionar canales o descartar parámetros', () => {
  const plan = prepareCatalog(catalog([
    record('same', 'https://example.invalid/a?x=1'),
    record('same', 'https://example.invalid/a?x=1', { name: 'Canal Uno' }),
    record('other', 'https://example.invalid/a?x=2', { source: { id: 'source', originalId: 'other' } }),
  ]));
  assert.equal(plan.records.length, 3);
  assert.deepEqual(plan.conflicts.find(item => item.type === 'legacy_id')?.ordinals, [0, 1]);
  assert.deepEqual(plan.conflicts.find(item => item.type === 'source_identifier')?.ordinals, [0, 1]);
  assert.deepEqual(plan.conflicts.find(item => item.type === 'shared_url')?.ordinals, [0, 1]);
  assert.deepEqual(plan.conflicts.find(item => item.type === 'similar_name')?.ordinals, [0, 1, 2]);
});

test('una colisión simulada conserva URLs distintas y se marca para revisión', () => {
  assert.deepEqual(detectDigestCollisions([
    { digest: 'candidate', url: 'https://example.invalid/a?x=1', ordinal: 1 },
    { digest: 'candidate', url: 'https://example.invalid/a?x=2', ordinal: 2 },
  ]), [{ type: 'digest_collision', ordinals: [1, 2] }]);
  assert.deepEqual(detectDigestCollisions([
    { digest: 'candidate', url: 'https://example.invalid/a', ordinal: 1 },
    { digest: 'candidate', url: 'https://example.invalid/a', ordinal: 2 },
  ]), []);
});

test('rechaza VOD, tipos mezclados y JSON inválido sin revelar su contenido', () => {
  assert.throws(() => prepareCatalog(Buffer.from(JSON.stringify({ version: 1, type: 'movies', records: [] }))), /TV o radio/);
  assert.throws(() => prepareCatalog(catalog([record('1', 'https://example.invalid/a', { type: 'radio' })])), /tipo/);
  assert.throws(() => prepareCatalog(Buffer.from('{"secret-value":')), error =>
    error instanceof Error && !error.message.includes('secret-value'));
});
