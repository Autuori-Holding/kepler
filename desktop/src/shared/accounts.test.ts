import { describe, expect, it } from 'vitest';
import { accountLabel, activate, deploymentName, deploymentUrl, deploymentUrlProblem, emailAddress, NO_ACCOUNTS, parseAccounts, removeAccount, upsertAccount, updateAccount } from './accounts';

const ids = () => {
  let n = 0;
  return () => `a${++n}`;
};
const work = { url: 'https://calm-heron-877.convex.cloud', email: 'studio@example.com', name: 'Mara Quinn', title: 'Studio Lumen' };
const home = { url: 'https://bright-otter-214.convex.cloud/', email: 'mara@example.com', name: 'Mara Quinn', title: '' };

describe('accounts', () => {
  it('spells one deployment one way', () => {
    expect(deploymentUrl(' HTTPS://Calm-Heron-877.convex.cloud// ')).toBe('https://calm-heron-877.convex.cloud');
    expect(deploymentUrl('http://127.0.0.1:3210')).toBe('http://127.0.0.1:3210');
    expect(deploymentUrl(' Calm-Heron-877 ')).toBe('https://calm-heron-877.convex.cloud');
    expect(deploymentUrl('localhost')).toBe('localhost');
    expect(deploymentName('https://calm-heron-877.convex.cloud')).toBe('calm-heron-877');
    expect(deploymentName('https://kepler.example.com')).toBe('kepler.example.com');
  });

  it('takes https anywhere, and http only for a backend on this computer', () => {
    for (const url of ['https://calm-heron-877.convex.cloud', 'https://kepler.example.com:8443', 'http://127.0.0.1:3210', 'http://127.4.5.6:3210', 'http://localhost:3210', 'http://[::1]:3210', 'HTTP://LOCALHOST:3210']) expect(deploymentUrlProblem(url), url).toBeNull();
    for (const url of ['http://my-server:3210', 'http://192.168.1.20:3210', 'http://10.0.0.5', 'http://kepler.example.com', 'http://localhost.example.com:3210', 'http://127.0.0.1.example.com', 'http://[::2]:3210']) expect(deploymentUrlProblem(url), url).toBe('http');
    for (const url of ['localhost', 'yourdeployment', '', 'ftp://example.com', 'file:///etc/hosts', 'ws://127.0.0.1:3210']) expect(deploymentUrlProblem(url), url).toBe('notUrl');
  });

  it('labels an account by its title, then its email, then its deployment', () => {
    expect(accountLabel(work)).toBe('Studio Lumen');
    expect(accountLabel(home)).toBe('mara@example.com');
    expect(accountLabel({ ...home, email: null })).toBe('bright-otter-214');
  });

  it('adds accounts, makes each new one active, and signs a deployment in again instead of adding it twice', () => {
    const id = ids();
    let s = upsertAccount(NO_ACCOUNTS, work, 1, id).accounts;
    s = upsertAccount(s, home, 2, id).accounts;
    expect(s.active).toBe('a2');
    expect(s.list.map((a) => a.url)).toEqual(['https://calm-heron-877.convex.cloud', 'https://bright-otter-214.convex.cloud']);
    const again = upsertAccount(s, { ...work, url: 'https://calm-heron-877.convex.cloud/', email: 'lumen@example.com' }, 3, id);
    expect(again.id).toBe('a1');
    expect(again.accounts.active).toBe('a1');
    expect(again.accounts.list).toHaveLength(2);
    expect(again.accounts.list[0]).toMatchObject({ email: 'lumen@example.com', lastUsedAt: 3 });
  });

  it('switches only to an account it has', () => {
    const s = upsertAccount(upsertAccount(NO_ACCOUNTS, work, 1, ids()).accounts, home, 2, () => 'b').accounts;
    expect(activate(s, 'a1', 5)).toMatchObject({ active: 'a1', list: [{ lastUsedAt: 5 }, { lastUsedAt: 2 }] });
    expect(activate(s, 'nope', 5)).toBe(s);
    expect(updateAccount(s, 'b', { title: 'Personal' }).list[1].title).toBe('Personal');
  });

  it('moves to the most recently used account when the active one signs out', () => {
    const id = ids();
    let s = upsertAccount(NO_ACCOUNTS, work, 1, id).accounts;
    s = upsertAccount(s, home, 2, id).accounts;
    s = upsertAccount(s, { ...work, url: 'https://quiet-lynx-503.convex.cloud', title: 'Orbit Labs' }, 3, id).accounts;
    s = activate(s, 'a1', 4);
    expect(removeAccount(s, 'a1').active).toBe('a3');
    expect(removeAccount(s, 'a2')).toMatchObject({ active: 'a1' });
    expect(removeAccount(removeAccount(removeAccount(s, 'a1'), 'a2'), 'a3')).toEqual(NO_ACCOUNTS);
  });

  it('reads a damaged list without losing the good entries', () => {
    expect(parseAccounts(null)).toEqual(NO_ACCOUNTS);
    expect(parseAccounts({ active: 'gone', list: [{ id: 'a1', url: 'https://x.convex.cloud/', keyed: 'yes' }, { url: 'no id' }, 7] })).toEqual({
      active: 'a1',
      list: [{ id: 'a1', url: 'https://x.convex.cloud', email: null, name: '', title: '', lastUsedAt: 0 }],
    });
  });

  it('takes only an email as an email, so a deployment kept in its place reads as no email', () => {
    expect(emailAddress(' mara@example.com ')).toBe('mara@example.com');
    expect(emailAddress('Mara+Kepler@Example.com')).toBe('mara+kepler@example.com');
    for (const bad of ['https://bright-otter-214.convex.cloud', 'bright-otter-214', 'bright-otter-214.eu-west-1', 'https://mara@example.com/kepler', 'mara@localhost', '', null, undefined, 7]) expect(emailAddress(bad)).toBeNull();
    const stored = { active: 'a1', list: [{ id: 'a1', url: 'https://bright-otter-214.convex.cloud', email: 'https://bright-otter-214.convex.cloud', name: '', title: '', lastUsedAt: 1 }, { id: 'a2', url: 'https://calm-heron-877.convex.cloud', email: 'bright-otter-214', name: '', title: '', lastUsedAt: 2 }, { id: 'a3', url: 'https://swift-lynx-5.convex.cloud', email: 'mara@example.com', name: '', title: '', lastUsedAt: 3 }] };
    expect(parseAccounts(stored).list.map((a) => a.email)).toEqual([null, null, 'mara@example.com']);
  });
});
