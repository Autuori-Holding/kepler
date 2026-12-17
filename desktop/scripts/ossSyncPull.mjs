// The sync's pull request on firecrawl/yoji (ossSync.mjs). It opens "Sync from <short sha>" from the pushed sync branch,
// or finds the open one that branch already has, and labels it `no release` while KEPLER_SYNC_NO_RELEASE is on (the
// default) or an open sync pull request already has that label, so merging a sync releases nothing until a maintainer
// turns releasing on, and a maintainer's no release choice carries over to the next sync.
import { NO_RELEASE } from './releaseAuto.mjs';

/** Whether sync pull requests get the no release label: on unless value says false, 0, off or no. */
export const noReleaseOn = (value) => !/^(false|0|off|no)$/i.test(String(value ?? '').trim());

/**
 * Whether an open sync pull request on repo (a sync/ branch) has the no release label, so a newer sync keeps a
 * maintainer's no release choice. Throws with GitHub's status when the read fails.
 */
export async function labelledSyncOpen({ repo, token, fetch = globalThis.fetch }) {
  const res = await fetch(`https://api.github.com/repos/${repo}/pulls?state=open&per_page=100`, {
    method: 'GET',
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' },
  });
  if (!res.ok) throw new Error(`GitHub didn't list ${repo}'s open pull requests (${res.status})`);
  const open = await res.json().catch(() => []);
  return open.some((pr) => pr.head?.ref?.startsWith('sync/') && pr.labels?.some((l) => l.name === NO_RELEASE));
}

/**
 * Opens the pull request from branch into main of repo, or finds the open one from that branch, then labels it no
 * release when noRelease is set. Returns its url and number, whether it already existed and whether it was labelled.
 * Throws with GitHub's status when a call fails.
 */
export async function openSyncPull({ repo, token, title, body, branch, noRelease, fetch = globalThis.fetch }) {
  const api = (path, method, data) =>
    fetch(`https://api.github.com/repos/${repo}/${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json' },
      ...(data ? { body: JSON.stringify(data) } : {}),
    });
  const res = await api('pulls', 'POST', { title, body, head: branch, base: 'main', maintainer_can_modify: false });
  let pr = await res.json().catch(() => ({}));
  const existing = res.status === 422 && JSON.stringify(pr).includes('already exists');
  if (existing) {
    const found = await api(`pulls?state=open&head=${encodeURIComponent(`${repo.split('/')[0]}:${branch}`)}`, 'GET');
    const open = found.ok ? await found.json().catch(() => []) : [];
    if (!open.length) throw new Error(`${branch} already has a pull request, but GitHub didn't return it (${found.status})`);
    pr = open[0];
  } else if (!res.ok) {
    throw new Error(`GitHub refused the pull request (${res.status})`);
  }
  if (noRelease) {
    const labelled = await api(`issues/${pr.number}/labels`, 'POST', { labels: [NO_RELEASE] });
    if (!labelled.ok) throw new Error(`GitHub refused the ${NO_RELEASE} label on #${pr.number} (${labelled.status})`);
  }
  return { url: pr.html_url, number: pr.number, existing, labelled: Boolean(noRelease) };
}
