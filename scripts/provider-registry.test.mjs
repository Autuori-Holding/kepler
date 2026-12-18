import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import {
  DEFAULT_MANIFEST,
  applyEnable,
  assertCanEnable,
  checkProviders,
  daysBetween,
  hashTermsText,
  normalizeTermsText,
  readManifest,
  validateManifest,
} from './provider-registry.mjs';

const FAKE_PAGE = '<html><body><h1>Terms</h1><p>Free plan is non-commercial.</p></body></html>';
const DIGEST = hashTermsText(normalizeTermsText(FAKE_PAGE, 'text/html'));

function provider(overrides = {}) {
  return {
    id: 'example-free',
    baseUrl: 'https://api.example.test/v1',
    auth: 'API key',
    commercialUse: 'no',
    rateLimits: '10 requests/day',
    attribution: 'Example attribution',
    termsUrl: 'https://example.test/terms',
    fallback: 'Another provider',
    lastVerified: '2026-12-18',
    ownerProduct: 'unassigned',
    termsDigest: DIGEST,
    enabledIn: [],
    ...overrides,
  };
}

function manifest(providers) {
  return { version: 1, providers };
}

function fakeFetch(body, status = 200, contentType = 'text/html') {
  return async () => new Response(body, { status, headers: { 'content-type': contentType } });
}

test('the committed manifest has the nine verified providers and valid fields', () => {
  const data = readManifest(DEFAULT_MANIFEST);
  const result = validateManifest(data);
  assert.equal(result.ok, true, result.errors.join('\n'));
  const ids = data.providers.map((item) => item.id);
  assert.deepEqual(ids, [
    'openrouter-free',
    'cloudflare-workers-ai',
    'nominatim',
    'open-charge-map',
    'hacker-news',
    'pexels',
    'open-meteo-free',
    'world-bank',
    'overpass-public',
  ]);
  for (const record of data.providers) {
    for (const field of ['baseUrl', 'auth', 'commercialUse', 'rateLimits', 'attribution', 'termsUrl', 'fallback', 'lastVerified', 'ownerProduct']) {
      assert.ok(record[field], `${record.id} missing ${field}`);
    }
    assert.match(record.lastVerified, /^\d{4}-\d{2}-\d{2}$/);
  }
  const byId = Object.fromEntries(data.providers.map((item) => [item.id, item]));
  assert.equal(byId['open-charge-map'].commercialUse, 'yes');
  assert.equal(byId['pexels'].commercialUse, 'yes');
  assert.equal(byId['nominatim'].commercialUse, 'restricted');
  assert.equal(byId['open-meteo-free'].commercialUse, 'no');
  assert.equal(byId['world-bank'].commercialUse, 'no');
  assert.equal(byId['overpass-public'].commercialUse, 'no');
  assert.match(byId.pexels.auth, /paused/i);
  assert.equal(byId.pexels.termsDigest, null, 'Pexels refuses automated reads (403)');
});

test('a commercial product refuses a provider whose commercialUse is not yes', () => {
  const data = readManifest(DEFAULT_MANIFEST);
  const byId = Object.fromEntries(data.providers.map((item) => [item.id, item]));
  assert.throws(
    () => assertCanEnable(byId['open-meteo-free'], 'Commercial Product', true),
    /refusing to enable open-meteo-free in commercial product Commercial Product: commercialUse is no/,
  );
  assert.doesNotThrow(() => assertCanEnable(byId['open-meteo-free'], 'Test Product', false));
  assert.doesNotThrow(() => assertCanEnable(byId['open-charge-map'], 'Commercial Product', true));
  assert.throws(
    () => applyEnable(manifest([provider({ commercialUse: 'restricted' })]), 'example-free', 'Commercial Product', true),
    /commercialUse is restricted/,
  );
  assert.equal(
    validateManifest(manifest([provider({ commercialUse: 'unknown', enabledIn: [{ product: 'Commercial Product', commercial: true }] })])).ok,
    false,
  );
});

test('the enable command refuses without changing the manifest', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kepler-provider-'));
  const copy = join(dir, 'providers.json');
  copyFileSync(DEFAULT_MANIFEST, copy);
  const before = readFileSync(copy, 'utf8');
  const result = spawnSync(
    process.execPath,
    ['scripts/provider-registry.mjs', 'enable', 'open-meteo-free', '--product', 'Commercial Product', '--commercial', '--write', '--manifest', copy],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /refusing to enable open-meteo-free/);
  assert.equal(readFileSync(copy, 'utf8'), before);
  rmSync(dir, { recursive: true, force: true });
});

test('check reports okay on unchanged terms, changed terms, missing baseline and unreadable pages', async () => {
  const ok = await checkProviders(
    manifest([provider()]),
    { today: '2026-12-18', fetchImpl: fakeFetch(FAKE_PAGE) },
  );
  assert.deepEqual(ok.findings, []);
  assert.equal(ok.providers[0].terms.status, 'ok');

  const changed = await checkProviders(
    manifest([provider()]),
    { today: '2026-12-18', fetchImpl: fakeFetch('<html><body><p>Terms changed today.</p></body></html>') },
  );
  assert.equal(changed.findings.some((item) => item.kind === 'changed'), true);

  const missing = await checkProviders(
    manifest([provider({ termsDigest: null })]),
    { today: '2026-12-18', fetchImpl: fakeFetch(FAKE_PAGE) },
  );
  assert.equal(missing.findings.some((item) => item.kind === 'missing-baseline'), true);

  const unreadable = await checkProviders(
    manifest([provider()]),
    { today: '2026-12-18', fetchImpl: fakeFetch('blocked', 403, 'text/plain') },
  );
  assert.equal(unreadable.findings.some((item) => item.kind === 'unreadable'), true);
});

test('check reports when lastVerified is older than 30 days', async () => {
  assert.equal(daysBetween('2026-11-01', '2026-12-18'), 47);
  const stale = await checkProviders(
    manifest([provider({ lastVerified: '2026-11-01' })]),
    { today: '2026-12-18', fetchImpl: fakeFetch(FAKE_PAGE) },
  );
  assert.equal(stale.providers[0].stale, true);
  assert.equal(stale.providers[0].ageDays, 47);
  assert.equal(stale.findings.some((item) => item.kind === 'stale'), true);
  const fresh = await checkProviders(
    manifest([provider({ lastVerified: '2026-11-18' })]),
    { today: '2026-12-18', fetchImpl: fakeFetch(FAKE_PAGE) },
  );
  assert.equal(fresh.findings.some((item) => item.kind === 'stale'), false);
});

test('normalization ignores scripts and whitespace but keeps visible terms text', () => {
  const a = '<html><head><style>.x{}</style><script>var token="1";</script></head><body><h1>Terms</h1>\n<p>Free plan is non-commercial.</p></body></html>';
  const b = '<html><body><h1>Terms</h1> <p>Free plan is non-commercial.</p><script>other()</script></body></html>';
  assert.equal(normalizeTermsText(a, 'text/html'), normalizeTermsText(b, 'text/html'));
  assert.equal(hashTermsText(normalizeTermsText(a, 'text/html')), hashTermsText(normalizeTermsText(b, 'text/html')));
  assert.notEqual(
    hashTermsText(normalizeTermsText(a, 'text/html')),
    hashTermsText(normalizeTermsText('<p>Other terms</p>', 'text/html')),
  );
});
