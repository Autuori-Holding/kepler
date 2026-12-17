// @vitest-environment edge-runtime
/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { defineSchema, makeFunctionReference } from 'convex/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { imageSigner, signer } from './fileProxy';
import { integrationTables } from './integrationsSchema';
import base from './schema';
import { sealedBefore } from './sealed.fixture';

const schema = defineSchema({ ...base.tables, ...integrationTables });
const modules = import.meta.glob('./**/*.ts');
const NOW = Date.parse('2026-11-14T18:00:00Z');
const MENTION = `${Math.floor(NOW / 1000) - 3600}.000100`;
const SITE = 'https://kepler-test.convex.site';
const FILES = 'https://files.slack.com/files-pri/T1-F1';
const VIDEO = { id: 'V1', title: 'clip.mov', mimetype: 'video/quicktime', size: 1000, mode: 'hosted', url_private: `${FILES}/clip.mov`, mp4: 'https://files.slack.com/files-tmb/T1-V1/clip.mp4', thumb_video: 'https://files.slack.com/files-tmb/T1-V1/thumb.jpg', thumb_video_w: 640, thumb_video_h: 360, permalink: 'https://example.slack.com/files/V1' };
const image = (id: string, url: string, size = 1000) => ({ id, title: `${id}.png`, mimetype: 'image/png', size, mode: 'hosted', url_private: url, original_w: 800, original_h: 600 });
const SECRET = 'proxy-secret-'.repeat(3);

/** The files on the mention search finds; a test can swap them. */
let mentionFiles: ReturnType<typeof image>[] = [];

/** Every request that left Convex: where it went, and the Authorization and Range it carried. */
let sent: { url: string; auth: string | null; range: string | null }[] = [];

function slack(url: URL): unknown {
  const method = url.pathname.replace('/api/', '');
  if (method === 'search.messages' && url.searchParams.get('query') === '<@U1>') {
    return { ok: true, messages: { matches: [{ ts: MENTION, user: 'U2', text: '<@U1> look', permalink: 'https://example.slack.com/archives/C1/p1', channel: { id: 'C1', name: 'general' }, files: mentionFiles }] } };
  }
  if (method === 'search.messages') return { ok: true, messages: { matches: [] } };
  if (method === 'users.info') return { ok: true, user: { id: url.searchParams.get('user'), name: 'ana', profile: { display_name: 'Ana' } } };
  if (method === 'conversations.replies') return { ok: true, messages: [{ ts: url.searchParams.get('ts'), user: 'U2', text: '<@U1> look', files: [VIDEO] }] };
  if (method === 'conversations.history') return { ok: true, messages: [] };
  return { ok: true };
}

/** files.slack.com's answer by file extension; the MP4 honours Range like Slack does. */
function file(url: URL, range: string | null): Response {
  const type = ({ png: 'image/png', svg: 'image/svg+xml', html: 'text/html', mp4: 'video/mp4' } as Record<string, string>)[url.pathname.split('.').pop()!] ?? 'application/octet-stream';
  if (url.pathname.endsWith('/moved.png')) return new Response(null, { status: 302, headers: { Location: 'https://elsewhere.example/shot.png' } });
  if (url.pathname.endsWith('/says-big.png')) return new Response(new Uint8Array(1000), { headers: { 'Content-Type': type, 'Content-Length': String(11 * 1024 * 1024) } });
  if (url.pathname.endsWith('/streams-big.png')) return new Response(new Blob([new Uint8Array(11 * 1024 * 1024)]).stream(), { headers: { 'Content-Type': type } });
  if (type === 'video/mp4' && range) return new Response(new Uint8Array(100), { status: 206, headers: { 'Content-Type': type, 'Content-Range': 'bytes 0-99/1000', 'Accept-Ranges': 'bytes', 'Content-Length': '100' } });
  return new Response(new Uint8Array(1000), { status: 200, headers: { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': '1000' } });
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.stubEnv('FILE_PROXY_SECRET', SECRET);
  mentionFiles = [image('F1', `${FILES}/shot.png`), image('F2', 'https://evil.example/files-pri/T1-F2/shot.png'), image('F3', 'https://files.slack.com.evil.example/shot.png')];
  vi.stubEnv('CONVEX_SITE_URL', SITE);
  sent = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const headers = new Headers(init?.headers);
    sent.push({ url: url.href, auth: headers.get('authorization'), range: headers.get('range') });
    if (url.host === 'slack.com') return new Response(JSON.stringify(slack(url)), { headers: { 'Content-Type': 'application/json' } });
    return file(url, headers.get('range'));
  }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function setup() {
  const t = convexTest(schema, modules);
  const id = (await t.run(async (ctx) => ctx.db.insert('connections', {
    provider: 'slack', accountId: 'T1:U1', label: 'Firecrawl', status: 'active', accessToken: await sealedBefore('xoxp-own'), scope: 'chat:write,files:read', createdAt: NOW, meta: { userId: 'U1', teamId: 'T1', users: {}, reactionsAt: 1 },
  } as never))) as Id<'connections'>;
  await t.mutation(api.data.init, {});
  return { t, id };
}

const proxied = (signed: string) => signed.slice(SITE.length);

describe('slack media auth', () => {
  it('no longer hands out Slack tokens', async () => {
    const { t } = await setup();
    expect('mediaAuth' in (await import('./inbox'))).toBe(false);
    await expect(t.action(makeFunctionReference<'action'>('inbox:mediaAuth'), {})).rejects.toThrow();
  });
});

describe('slack images copied into the inbox', () => {
  it('sends the Slack token only to files.slack.com, and never fetches another host', async () => {
    const { t, id } = await setup();
    await t.action(internal.integrations.syncConnection, { id });
    expect(sent.filter((s) => !s.url.startsWith('https://slack.com/'))).toEqual([{ url: `${FILES}/shot.png`, auth: 'Bearer xoxp-own', range: null }]);
    const [item] = await t.query(api.inbox.list, {});
    expect(item!.images?.map((i) => i.fileId)).toEqual(['F1']);
  });

  it('skips an image over 10 MB, by Slack’s size, the reply’s length or what it sends, and one that redirects', async () => {
    mentionFiles = [image('F1', `${FILES}/huge.png`, 20 * 1024 * 1024), image('F2', `${FILES}/says-big.png`), image('F3', `${FILES}/streams-big.png`), image('F4', `${FILES}/moved.png`)];
    const { t, id } = await setup();
    await t.action(internal.integrations.syncConnection, { id });
    expect(sent.filter((s) => s.url.startsWith(FILES)).map((s) => s.url.slice(FILES.length))).toEqual(['/says-big.png', '/streams-big.png', '/moved.png']);
    const [item] = await t.query(api.inbox.list, {});
    expect(item!.title).toBeTruthy();
    expect(item!.images).toBeUndefined();
    expect(await t.run(async (ctx) => (await ctx.db.system.query('_storage').collect()).length)).toBe(0);
  });
});

describe('/inbox/image', () => {
  const status = async (t: ReturnType<typeof convexTest>, u: URL) => (await t.fetch(`${u.pathname}${u.search}`)).status;
  const tweak = (u: URL, k: string, v: string) => {
    const out = new URL(u);
    out.searchParams.set(k, v);
    return out;
  };

  it('lists synced images as signed, expiring links that serve the stored copy, never a storage URL', async () => {
    const { t, id } = await setup();
    await t.action(internal.integrations.syncConnection, { id });
    const [item] = await t.query(api.inbox.list, {});
    const [img] = item!.images!;
    expect(img).toEqual({ fileId: 'F1', url: expect.stringMatching(`^${SITE}/inbox/image\\?`), width: 800, height: 600 });
    const stored = await t.run(async (ctx) => (await ctx.db.query('inbox').first())!.images!);
    expect(stored[0]!.url).toBeUndefined();
    sent = [];
    const res = await t.fetch(proxied(img!.url));
    expect(sent).toEqual([]);
    expect(res.status).toBe(200);
    expect(Object.fromEntries(['content-type', 'content-disposition', 'x-content-type-options', 'content-security-policy', 'cache-control'].map((h) => [h, res.headers.get(h)]))).toEqual({
      'content-type': 'image/png', 'content-disposition': 'inline', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox", 'cache-control': 'private, max-age=86400, immutable',
    });
    expect((await res.arrayBuffer()).byteLength).toBe(1000);
  });

  it('keeps a link the same across refreshes that day, so images stay cached', async () => {
    const { t, id } = await setup();
    await t.action(internal.integrations.syncConnection, { id });
    const first = (await t.query(api.inbox.list, {}))[0]!.images![0]!.url;
    vi.setSystemTime(NOW + 3 * 3600_000);
    expect((await t.query(api.inbox.list, {}))[0]!.images![0]!.url).toBe(first);
  });

  it('refuses a tampered, swapped or expired link', async () => {
    const { t, id } = await setup();
    const [a, b] = await t.run(async (ctx) => [await ctx.storage.store(new Blob(['a'], { type: 'image/png' })), await ctx.storage.store(new Blob(['b'], { type: 'image/png' }))]);
    const good = new URL(await imageSigner()!(a));
    const other = new URL(await imageSigner()!(b));
    expect(await status(t, tweak(good, 's', `${good.searchParams.get('s')!.slice(0, -1)}A`))).toBe(403);
    expect(await status(t, tweak(good, 's', ''))).toBe(403);
    expect(await status(t, tweak(good, 'f', other.searchParams.get('f')!))).toBe(403);
    expect(await status(t, tweak(good, 'e', String(Number(good.searchParams.get('e')) + 86_400_000)))).toBe(403);
    expect(await status(t, new URL(await imageSigner('legacy', NOW - 10 * 86_400_000)!(a)))).toBe(403);
    const slackLink = new URL(await signer(id)(`${FILES}/shot.png`));
    expect(await status(t, new URL(`${SITE}/inbox/image?f=${a}&e=${slackLink.searchParams.get('e')}&s=${slackLink.searchParams.get('s')}`))).toBe(403);
    expect(await status(t, good)).toBe(200);
    vi.setSystemTime(NOW + 3 * 86_400_000);
    expect(await status(t, good)).toBe(403);
  });

  it('still shows images on rows stored with a permanent storage URL, through a signed link instead', async () => {
    const { t, id } = await setup();
    const legacy = 'https://kepler-test.convex.cloud/api/storage/old-permanent-link';
    await t.run(async (ctx) => {
      const storageId = await ctx.storage.store(new Blob([new Uint8Array(7)], { type: 'image/jpeg' }));
      const row = { provider: 'slack', connectionId: id, kind: 'dm', title: 'Lunch?', body: 'Lunch?', author: 'Mira Okafor', context: 'Direct message', url: 'https://example.slack.com/archives/D1/p1', createdAt: NOW, read: false };
      await ctx.db.insert('inbox', { ...row, externalId: 'T1:U1:D1:dm', archived: false, images: [{ fileId: 'F9', src: `${FILES}/lunch.jpg`, storageId, url: legacy, width: 40, height: 30 }] } as never);
      await ctx.db.insert('inbox', { ...row, externalId: 'T1:U1:D2:dm', archived: true, archivedAt: NOW, images: [{ fileId: 'F8', storageId, url: legacy }] } as never);
    });
    for (const [item] of [await t.query(api.inbox.list, {}), await t.query(api.inbox.archived, {})]) {
      const [img] = item!.images!;
      expect(img!.url).toEqual(expect.stringMatching(`^${SITE}/inbox/image\\?`));
      expect(JSON.stringify(item)).not.toContain(legacy);
      const res = await t.fetch(proxied(img!.url));
      expect([res.status, res.headers.get('content-type'), (await res.arrayBuffer()).byteLength]).toEqual([200, 'image/jpeg', 7]);
    }
  });

  it('leaves images out of the list instead of failing it when FILE_PROXY_SECRET is not set', async () => {
    const { t, id } = await setup();
    await t.action(internal.integrations.syncConnection, { id });
    vi.stubEnv('FILE_PROXY_SECRET', '');
    const [item] = await t.query(api.inbox.list, {});
    expect(item!.title).toBeTruthy();
    expect(item!.images).toBeUndefined();
  });

  it('signs nothing with a FILE_PROXY_SECRET shorter than 32 characters, and serves no link it signed before', async () => {
    const { t, id } = await setup();
    await t.action(internal.integrations.syncConnection, { id });
    const signed = (await t.query(api.inbox.list, {}))[0]!.images![0]!.url;
    vi.stubEnv('FILE_PROXY_SECRET', 'short-secret');
    expect((await t.query(api.inbox.list, {}))[0]!.images).toBeUndefined();
    expect(imageSigner()).toBeNull();
    await expect(signer(id)(`${FILES}/shot.png`)).rejects.toThrow('FILE_PROXY_SECRET is shorter than 32 characters');
    expect(await t.fetch(proxied(signed)).then((r) => r.status, () => 'refused')).not.toBe(200);
    vi.stubEnv('FILE_PROXY_SECRET', 'x'.repeat(31));
    expect(imageSigner()).toBeNull();
    vi.stubEnv('FILE_PROXY_SECRET', 'x'.repeat(32));
    expect(imageSigner()).not.toBeNull();
  });
});

describe('slack videos in a thread', () => {
  it('stream through the signed /slack/file proxy, with Range passed both ways', async () => {
    const { t, id } = await setup();
    await t.action(internal.integrations.syncConnection, { id });
    const [item] = await t.query(api.inbox.list, {});
    const [m] = (await t.action(api.inbox.thread, { id: item!._id }))!;
    const video = m!.attachments![0]!;
    expect(video).toMatchObject({ kind: 'video', thumb: expect.stringMatching(`^${SITE}/slack/file\\?`), stream: expect.stringMatching(`^${SITE}/slack/file\\?`) });
    expect(video.stream).toBe(await signer(id, 'legacy')(VIDEO.mp4));
    sent = [];
    const res = await t.fetch(proxied(video.stream!), { headers: { Range: 'bytes=0-99' } });
    expect(sent).toEqual([{ url: VIDEO.mp4, auth: 'Bearer xoxp-own', range: 'bytes=0-99' }]);
    expect(res.status).toBe(206);
    expect(Object.fromEntries(['content-type', 'content-range', 'accept-ranges', 'content-length', 'content-disposition', 'x-content-type-options'].map((h) => [h, res.headers.get(h)]))).toEqual({
      'content-type': 'video/mp4', 'content-range': 'bytes 0-99/1000', 'accept-ranges': 'bytes', 'content-length': '100', 'content-disposition': 'inline', 'x-content-type-options': 'nosniff',
    });
    expect((await res.arrayBuffer()).byteLength).toBe(100);
  });
});

describe('/slack/file', () => {
  it('shows images, video and audio inline and downloads everything else, sandboxed and never sniffed', async () => {
    const { t, id } = await setup();
    const sign = signer(id);
    const served = async (name: string) => {
      const res = await t.fetch(proxied(await sign(`${FILES}/${name}`)));
      return [res.status, res.headers.get('content-type'), res.headers.get('content-disposition'), res.headers.get('x-content-type-options'), res.headers.get('content-security-policy')];
    };
    const csp = "default-src 'none'; sandbox";
    expect(await served('shot.png')).toEqual([200, 'image/png', 'inline', 'nosniff', csp]);
    expect(await served('clip.mp4')).toEqual([200, 'video/mp4', 'inline', 'nosniff', csp]);
    expect(await served('logo.svg')).toEqual([200, 'image/svg+xml', 'attachment', 'nosniff', csp]);
    expect(await served('page.html')).toEqual([200, 'text/html', 'attachment', 'nosniff', csp]);
    expect(await served('blob.bin')).toEqual([200, 'application/octet-stream', 'attachment', 'nosniff', csp]);
  });

  it('refuses a bad or swapped signature, an expired URL and a host other than files.slack.com', async () => {
    const { t, id } = await setup();
    const good = new URL(await signer(id)(`${FILES}/shot.png`));
    const other = new URL(await signer(id)(`${FILES}/other.png`));
    const status = async (u: URL) => (await t.fetch(`${u.pathname}${u.search}`)).status;
    const tweak = (u: URL, k: string, v: string) => {
      const out = new URL(u);
      out.searchParams.set(k, v);
      return out;
    };
    sent = [];
    expect(await status(tweak(good, 's', `${good.searchParams.get('s')!.slice(0, -1)}A`))).toBe(403);
    expect(await status(tweak(good, 's', ''))).toBe(403);
    expect(await status(tweak(good, 'u', other.searchParams.get('u')!))).toBe(403);
    expect(await status(tweak(good, 'e', String(Number(good.searchParams.get('e')) + 86_400_000)))).toBe(403);
    expect(await status(new URL(await signer(id, 'legacy', NOW - 10 * 86_400_000)(`${FILES}/shot.png`)))).toBe(403);
    expect(await status(new URL(await signer(id)('https://evil.example/files-pri/T1-F1/shot.png')))).toBe(400);
    expect(await status(new URL(await signer(id)('https://files.slack.com.evil.example/shot.png')))).toBe(400);
    expect(sent).toEqual([]);
    expect(await status(good)).toBe(200);
  });

  it('sends the token with a time limit and never follows Slack’s redirect with it', async () => {
    const { t, id } = await setup();
    const res = await t.fetch(proxied(await signer(id)(`${FILES}/moved.png`)));
    expect([res.status, await res.text()]).toEqual([502, 'unavailable']);
    const [, init] = vi.mocked(fetch).mock.calls.at(-1)! as [string, RequestInit];
    expect(init).toMatchObject({ redirect: 'manual' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(sent.filter((s) => s.url.includes('elsewhere'))).toEqual([]);
  });
});

describe('link windows', () => {
  const HOUR = 3_600_000;
  const WINDOW = Math.floor(NOW / HOUR);
  const expiry = (url: string) => Number(new URL(url).searchParams.get('e'));
  const listed = async (t: ReturnType<typeof convexTest>, args: { window?: number }) => (await t.query(api.inbox.list, args))[0]!.images![0]!.url;

  it('signs short links for apps that send a window, and the old long ones for builds that don’t', async () => {
    const { t, id } = await setup();
    await t.action(internal.integrations.syncConnection, { id });
    expect(expiry(await listed(t, { window: WINDOW }))).toBe(Date.parse('2026-11-14T20:00:00Z'));
    expect(expiry(await listed(t, {}))).toBe(Date.parse('2026-11-16T00:00:00Z'));
    vi.setSystemTime(NOW + 59 * 60_000);
    expect(expiry(await listed(t, { window: WINDOW }))).toBe(Date.parse('2026-11-14T20:00:00Z'));
    const archived = await t.run(async (ctx) => {
      const row = (await ctx.db.query('inbox').first())!;
      await ctx.db.patch(row._id, { archived: true, archivedAt: NOW });
      return row._id;
    });
    const [gone] = await t.query(api.inbox.archived, { window: WINDOW });
    expect([gone!._id, expiry(gone!.images![0]!.url)]).toEqual([archived, Date.parse('2026-11-14T20:00:00Z')]);
    expect(expiry((await t.query(api.inbox.archived, {}))[0]!.images![0]!.url)).toBe(Date.parse('2026-11-16T00:00:00Z'));
  });

  it('takes the expiry from the server’s clock, never from the window the app sent', async () => {
    const { t, id } = await setup();
    await t.action(internal.integrations.syncConnection, { id });
    for (const window of [0, WINDOW - 50, WINDOW + 1000, -1]) expect(expiry(await listed(t, { window }))).toBe(Date.parse('2026-11-14T20:00:00Z'));
  });

  it('keeps a link the same within a window, and signs a new one in the next', async () => {
    const { t, id } = await setup();
    await t.action(internal.integrations.syncConnection, { id });
    const first = await listed(t, { window: WINDOW });
    vi.setSystemTime(NOW + 30 * 60_000);
    expect(await listed(t, { window: WINDOW })).toBe(first);
    vi.setSystemTime(NOW + HOUR);
    const next = await listed(t, { window: WINDOW + 1 });
    expect(next).not.toBe(first);
    expect(new URL(next).searchParams.get('f')).toBe(new URL(first).searchParams.get('f'));
    expect(expiry(next) - expiry(first)).toBe(HOUR);
  });

  it('refuses a short link once its window is over, while the next window’s link still serves', async () => {
    const { t, id } = await setup();
    await t.action(internal.integrations.syncConnection, { id });
    const short = await listed(t, { window: WINDOW });
    const long = await listed(t, {});
    expect((await t.fetch(proxied(short))).status).toBe(200);
    vi.setSystemTime(Date.parse('2026-11-14T20:00:00Z'));
    expect((await t.fetch(proxied(short))).status).toBe(200);
    vi.setSystemTime(Date.parse('2026-11-14T20:00:00Z') + 1);
    expect((await t.fetch(proxied(short))).status).toBe(403);
    expect((await t.fetch(proxied(await listed(t, { window: WINDOW + 2 })))).status).toBe(200);
    expect((await t.fetch(proxied(long))).status).toBe(200);
  });

  it('signs a thread’s Slack files short when the app sends a window, on every read that returns the thread', async () => {
    const { t, id } = await setup();
    await t.action(internal.integrations.syncConnection, { id });
    const [item] = await t.query(api.inbox.list, { window: WINDOW });
    const stream = (messages: { attachments?: { stream?: string }[] }[] | null) => messages![0]!.attachments![0]!.stream!;
    const short = stream(await t.action(api.inbox.thread, { id: item!._id, window: WINDOW }));
    expect(short).toBe(await signer(id, 'window')(VIDEO.mp4));
    expect(expiry(short)).toBe(Date.parse('2026-11-14T20:00:00Z'));
    expect(expiry(stream(await t.action(api.inbox.thread, { id: item!._id })))).toBe(Date.parse('2026-11-16T00:00:00Z'));
    expect(expiry(stream(await t.action(api.inbox.react, { id: item!._id, ts: MENTION, name: 'tada', on: true, window: WINDOW })))).toBe(Date.parse('2026-11-14T20:00:00Z'));
    expect(expiry(stream(await t.action(api.inbox.react, { id: item!._id, ts: MENTION, name: 'tada', on: false })))).toBe(Date.parse('2026-11-16T00:00:00Z'));
    expect((await t.fetch(proxied(short))).status).toBe(200);
    vi.setSystemTime(Date.parse('2026-11-14T20:00:00Z') + 1);
    expect((await t.fetch(proxied(short))).status).toBe(403);
  });

  it('signs Slack file links for one window apart from the next', async () => {
    const { id } = await setup();
    const now = await signer(id, 'window')(VIDEO.mp4);
    const later = await signer(id, 'window', NOW + HOUR)(VIDEO.mp4);
    expect(later).not.toBe(now);
    expect(await signer(id, 'window', NOW + 59 * 60_000)(VIDEO.mp4)).toBe(now);
  });
});
