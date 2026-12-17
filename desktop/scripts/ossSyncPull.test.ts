import { describe, expect, it } from 'vitest';
import { labelledSyncOpen, noReleaseOn, openSyncPull } from './ossSyncPull.mjs';

type Call = { url: string; method: string; body?: unknown };

/** A stand-in for GitHub's API: each call gets the next response, and every call is recorded. */
function github(...responses: [number, unknown][]) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: { method: string; body?: string }) => {
    calls.push({ url, method: init.method, ...(init.body ? { body: JSON.parse(init.body) } : {}) });
    const [status, json] = responses.shift() ?? [500, {}];
    return { status, ok: status >= 200 && status < 300, json: async () => json };
  };
  return { calls, fetch };
}

const sync = { repo: 'example-org/kepler', token: 't', title: 'Sync from aaaaaaaaaaaa', body: 'body', branch: 'sync/aaaaaaaaaaaa' };
const created = { number: 7, html_url: 'https://github.com/example-org/kepler/pull/7' };

describe('the sync pull request', () => {
  it('opens and labels a new one no release', async () => {
    const gh = github([201, created], [200, [{ name: 'no release' }]]);
    expect(await openSyncPull({ ...sync, noRelease: true, fetch: gh.fetch })).toEqual({ url: created.html_url, number: 7, existing: false, labelled: true });
    expect(gh.calls).toEqual([
      { url: 'https://api.github.com/repos/example-org/kepler/pulls', method: 'POST', body: { title: sync.title, body: 'body', head: sync.branch, base: 'main', maintainer_can_modify: false } },
      { url: 'https://api.github.com/repos/example-org/kepler/issues/7/labels', method: 'POST', body: { labels: ['no release'] } },
    ]);
  });

  it('labels the open one its branch already has', async () => {
    const gh = github([422, { errors: [{ message: 'A pull request already exists for example-org:sync/aaaaaaaaaaaa.' }] }], [200, [created]], [200, []]);
    expect(await openSyncPull({ ...sync, noRelease: true, fetch: gh.fetch })).toEqual({ url: created.html_url, number: 7, existing: true, labelled: true });
    expect(gh.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'POST https://api.github.com/repos/example-org/kepler/pulls',
      'GET https://api.github.com/repos/example-org/kepler/pulls?state=open&head=example-org%3Async%2Faaaaaaaaaaaa',
      'POST https://api.github.com/repos/example-org/kepler/issues/7/labels',
    ]);
  });

  it('adds no label once releasing is on', async () => {
    const gh = github([201, created]);
    expect(await openSyncPull({ ...sync, noRelease: false, fetch: gh.fetch })).toMatchObject({ number: 7, labelled: false });
    expect(gh.calls).toHaveLength(1);
  });

  it('fails when GitHub refuses the pull request, the lookup or the label', async () => {
    await expect(openSyncPull({ ...sync, noRelease: true, fetch: github([403, {}]).fetch })).rejects.toThrow('GitHub refused the pull request (403)');
    await expect(openSyncPull({ ...sync, noRelease: true, fetch: github([422, { message: 'already exists' }], [200, []]).fetch })).rejects.toThrow("didn't return it (200)");
    await expect(openSyncPull({ ...sync, noRelease: true, fetch: github([201, created], [403, {}]).fetch })).rejects.toThrow('GitHub refused the no release label on #7 (403)');
  });

  it('carries no release over from an open labelled sync pull request, and only from a sync one', async () => {
    const pull = (ref: string, labels: string[]) => ({ head: { ref }, labels: labels.map((name) => ({ name })) });
    const gh = github([200, [pull('dependabot/npm', ['no release']), pull('sync/bbbbbbbbbbbb', ['no release'])]]);
    expect(await labelledSyncOpen({ repo: sync.repo, token: 't', fetch: gh.fetch })).toBe(true);
    expect(gh.calls).toEqual([{ url: 'https://api.github.com/repos/example-org/kepler/pulls?state=open&per_page=100', method: 'GET' }]);
    expect(await labelledSyncOpen({ repo: sync.repo, token: 't', fetch: github([200, [pull('sync/bbbbbbbbbbbb', []), pull('feature', ['no release'])]]).fetch })).toBe(false);
    expect(await labelledSyncOpen({ repo: sync.repo, token: 't', fetch: github([200, []]).fetch })).toBe(false);
    await expect(labelledSyncOpen({ repo: sync.repo, token: 't', fetch: github([403, {}]).fetch })).rejects.toThrow("GitHub didn't list example-org/kepler's open pull requests (403)");
  });

  it('labels unless KEPLER_SYNC_NO_RELEASE says false', () => {
    for (const v of [undefined, '', 'true', '1', 'yes']) expect(noReleaseOn(v), String(v)).toBe(true);
    for (const v of ['false', 'FALSE', '0', 'off', 'no', ' false ']) expect(noReleaseOn(v), v).toBe(false);
  });
});
