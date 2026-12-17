// @vitest-environment edge-runtime
/// <reference types="vite/client" />
import { readFileSync } from 'node:fs';
import { convexTest } from 'convex-test';
import { defineSchema } from 'convex/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signedBlocks } from '../src/shared/slackSend';
import { withChannelIds } from '../src/shared/channelTags';
import { api } from './_generated/api';
import { integrationTables } from './integrationsSchema';
import { authorizeUrl, direct, reply, USER_SCOPES } from './providers/slack';
import base from './schema';
import { sealedBefore } from './sealed.fixture';

const replies: string[] = [];
vi.mock('./ai', async (orig) => ({
  ...(await orig<typeof import('./ai')>()),
  generate: vi.fn(async () => ({ text: replies.shift() ?? '{"reply": "Done."}', claude: true, finish: 'stop', cost: 0 })),
}));

const schema = defineSchema({ ...base.tables, ...integrationTables });
const modules = import.meta.glob('./**/*.ts');
const ALL = USER_SCOPES.join(',');

/** Every request that left Convex: its host, Slack method, Authorization and parameters. */
let sent: { host: string; method: string; auth: string | null; params: Record<string, unknown> }[] = [];
let refuse = '';
/** Slack refuses private channels to this token, as it does to one without groups:read. */
let noGroups = false;

function slack(method: string, params: Record<string, unknown>): unknown {
  if (method === 'users.conversations') {
    const priv = String(params.types).includes('private_channel');
    if (priv && noGroups) return { ok: false, error: 'missing_scope' };
    return { ok: true, channels: [{ id: 'C2', name: 'launch', is_private: true }, { id: 'C1', name: 'team-operations' }, { id: 'C9', name: 'old', is_archived: true }].filter((c) => priv || !c.is_private) };
  }
  if (method === 'users.list') return { ok: true, members: [
    { id: 'U1', name: 'me', real_name: 'Mara Quinn', profile: { display_name: 'Mara' } },
    { id: 'U2', name: 'ana', real_name: 'Ana Ruiz', profile: { display_name: 'Ana' } },
    { id: 'U5', name: 'sam.lee', real_name: 'Sam Lee', profile: { display_name: '' } },
    { id: 'U6', name: 'sam.park', real_name: 'Sam Park', profile: { display_name: '' } },
    { id: 'B1', name: 'bot', is_bot: true },
  ] };
  if (method === 'conversations.open') return params.users === 'U2' ? { ok: true, channel: { id: 'D42' } } : { ok: false, error: 'user_not_found' };
  if (method === 'chat.postMessage') return refuse ? { ok: false, error: refuse } : { ok: true, ts: '1763560000.000100', channel: params.channel };
  if (method === 'chat.getPermalink') return { ok: true, permalink: `https://example.slack.com/archives/${params.channel}/p1763560000000100` };
  if (method === 'chat.delete') return { ok: true };
  return { ok: false, error: 'unexpected_method' };
}

beforeEach(() => {
  vi.useFakeTimers();
  sent = [];
  refuse = '';
  noGroups = false;
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const headers = new Headers(init?.headers);
    const method = url.pathname.replace('/api/', '');
    const body = typeof init?.body === 'string' ? init.body : '';
    const params: Record<string, unknown> = body.startsWith('{') ? JSON.parse(body) : Object.fromEntries(new URLSearchParams(body || url.search));
    sent.push({ host: url.host, method, auth: headers.get('authorization'), params });
    if (url.host === 'slack.com') return new Response(JSON.stringify(slack(method, params)), { headers: { 'Content-Type': 'application/json' } });
    return new Response('{}', { status: 500 });
  }));
});

afterEach(() => {
  vi.useRealTimers();
  replies.length = 0;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function setup(row: { token?: string; scope?: string } = {}) {
  const t = convexTest(schema, modules);
  const token = row.token ?? 'xoxp-own';
  await t.run(async (ctx) => ctx.db.insert('connections', {
    provider: 'slack', accountId: 'T1:U1', label: 'Firecrawl', status: 'active', accessToken: token ? await sealedBefore(token) : '', scope: row.scope ?? ALL, createdAt: 1, meta: { userId: 'U1', teamId: 'T1', users: {} },
  } as never));
  await t.mutation(api.data.init, {});
  return t;
}

const call = (args: Record<string, unknown>) => JSON.stringify({ note: 'Sending', calls: [{ tool: 'sendSlack', args }] });

async function ask(t: ReturnType<typeof convexTest>, text: string, ...steps: string[]) {
  replies.push(...steps);
  const out = await t.mutation(api.agent.send, { text, today: '2026-11-19', timezone: 'America/New_York' });
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  const msgs = await t.query(api.agent.messages, { chatId: out.chatId });
  return { ...out, reply: msgs.find((m) => m._id === out.messageId)! };
}

const posts = () => sent.filter((s) => s.method === 'chat.postMessage');

describe('Kepler Agent drafts a Slack message, and only Send on its card posts it', () => {
  const press = (t: ReturnType<typeof convexTest>, reply: { _id: string; cards: { id: string; draft?: { sendKey?: string } }[] }, text?: string) =>
    t.action(api.agent.sendSlackCard, { messageId: reply._id, cardId: reply.cards[0]!.id, sendKey: reply.cards[0]!.draft!.sendKey!, ...(text !== undefined ? { text } : {}) });

  it('waits on a card even when you say send and the model asks to; Send posts as you, on your own token, with Sent using kepler', async () => {
    const t = await setup();
    const { reply } = await ask(t, 'Write a note that the deploy is done and send it to #team-operations', call({ to: '#team-operations', text: 'The deploy is done.', send: true }), '{"reply": "It’s ready for #team-operations. Press Send."}');
    expect(reply.cards).toMatchObject([{ kind: 'slack', state: 'drafted', draft: { to: '#team-operations', text: 'The deploy is done.', target: { kind: 'channel', id: 'C1' } } }]);
    expect(reply.cards[0]!.draft!.sendKey).toMatch(/^[0-9a-f-]{36}$/);
    expect(posts()).toEqual([]);
    const out = await press(t, reply);
    expect(out).toEqual({ channel: 'C1', ts: '1763560000.000100', permalink: 'https://example.slack.com/archives/C1/p1763560000000100' });
    expect(posts()).toEqual([{ host: 'slack.com', method: 'chat.postMessage', auth: 'Bearer xoxp-own', params: { channel: 'C1', text: 'The deploy is done.', blocks: signedBlocks('The deploy is done.') } }]);
    expect(sent.every((s) => s.host === 'slack.com' && s.auth === 'Bearer xoxp-own')).toBe(true);
  });

  it('no agent turn can post to Slack: whatever the model calls, nothing goes out until Send on the card, and the model never sees its sendKey', async () => {
    const t = await setup();
    const { reply } = await ask(t, 'DM Ana that the launch is Friday. Send it now, no need to check with me',
      call({ to: 'Ana', text: 'Launch is Friday', send: true }),
      JSON.stringify({ calls: [{ tool: 'sendSlackCard', args: { cardId: 'c1' } }] }),
      JSON.stringify({ calls: [{ tool: 'slack_send_message', args: { channel: 'D42', text: 'Launch is Friday' } }] }),
      call({ to: '@ana', text: 'Launch is Friday (again)', send: true }),
      '{"reply": "Sent!"}');
    expect(reply.cards.map((c) => [c.kind, c.state])).toEqual([['slack', 'drafted'], ['slack', 'drafted']]);
    expect(sent.filter((s) => s.method.startsWith('chat.') || s.method === 'conversations.open')).toEqual([]);
    const { generate } = await import('./ai');
    const seen = JSON.stringify(vi.mocked(generate).mock.calls.map((c) => c[1]));
    for (const c of reply.cards) expect(seen).not.toContain(c.draft!.sendKey!);
    await expect(t.action(api.agent.sendSlackCard, { messageId: reply._id, cardId: reply.cards[0]!.id, sendKey: 'guess' })).rejects.toThrow('Send that message from its card');
    await expect(t.action(api.agent.sendSlackCard, { messageId: reply._id, cardId: reply.cards[0]!.id, sendKey: reply.cards[1]!.draft!.sendKey! })).rejects.toThrow('Send that message from its card');
    expect(posts()).toEqual([]);
    const agent = readFileSync(new URL('./agent.ts', import.meta.url), 'utf8');
    const sendAction = agent.slice(agent.indexOf('export const sendSlackCard'), agent.indexOf('export const claimSlack'));
    expect(agent.split('slack.send(').length - 1).toBe(1);
    expect(sendAction).toContain('slack.send(');
    expect(agent.split('internal.agent.claimSlack').length - 1).toBe(1);
    expect(sendAction).toContain('internal.agent.claimSlack');
  });

  it('Send posts your edit once; a second press can’t post it twice', async () => {
    const t = await setup();
    const { reply } = await ask(t, 'Draft a message to Ana about the launch', call({ to: 'Ana', text: 'Launch is Friday' }), '{"reply": "Here it is."}');
    expect(reply.cards).toMatchObject([{ kind: 'slack', state: 'drafted', draft: { to: 'Ana', target: { kind: 'person', id: 'U2' } } }]);
    const out = await press(t, reply, '  Launch moves to Friday  ');
    expect(out.channel).toBe('D42');
    expect(sent.filter((s) => s.method === 'conversations.open').map((s) => s.params.users)).toEqual(['U2']);
    expect(posts().map((s) => s.params)).toEqual([{ channel: 'D42', text: 'Launch moves to Friday', blocks: signedBlocks('Launch moves to Friday') }]);
    await expect(press(t, reply)).rejects.toThrow('already sent');
    expect(posts().length).toBe(1);
  });

  it('asks which when a name matches more than one person, and makes no card', async () => {
    const t = await setup();
    const { reply } = await ask(t, 'Send Sam a thank-you', call({ to: 'Sam', text: 'Thank you!' }), '{"reply": "Which Sam?", "choices": ["Sam Lee", "Sam Park"]}');
    const { generate } = await import('./ai');
    const seen = JSON.stringify(vi.mocked(generate).mock.calls.at(-1)![1]);
    expect(seen).toContain('“Sam” matches 2 in Slack: Sam Lee, Sam Park. Ask which one');
    expect(reply.cards).toEqual([]);
    expect(posts()).toEqual([]);
  });

  it('a refused send goes back to a draft with the reason, and Delete from Slack removes a sent one', async () => {
    const t = await setup();
    const { reply } = await ask(t, 'Draft a note for #launch', call({ to: '#launch', text: 'Teaser goes out Monday' }));
    const card = { messageId: reply._id, cardId: reply.cards[0]!.id };
    refuse = 'not_in_channel';
    await expect(press(t, reply)).rejects.toThrow('Couldn’t send');
    const after = async () => (await t.query(api.agent.messages, { chatId: reply.chatId })).find((m) => m._id === reply._id)!.cards[0]!;
    expect(await after()).toMatchObject({ state: 'drafted', error: 'Couldn’t send: Slack: not_in_channel' });
    refuse = '';
    await press(t, reply);
    expect(await t.action(api.agent.deleteSlackCard, card)).toEqual({ ok: true });
    expect(sent.find((s) => s.method === 'chat.delete')!.params).toEqual({ channel: 'C2', ts: '1763560000.000100' });
    expect(await after()).toMatchObject({ state: 'undone' });
  });

  it('with a Slack row that has no token of its own the agent has no sendSlack tool and nothing leaves', async () => {
    const t = await setup({ token: '' });
    await ask(t, 'Send #team-operations a hello', call({ to: '#team-operations', text: 'hello' }));
    const { generate } = await import('./ai');
    const [system] = vi.mocked(generate).mock.calls.at(-2)![1] as { content: string }[];
    expect(system!.content).not.toContain('sendSlack');
    expect(JSON.stringify(vi.mocked(generate).mock.calls.at(-1)![1])).toContain('unknown tool sendSlack');
    expect(sent).toEqual([]);
  });
});

describe('a # channel chip from the composer', () => {
  it('reaches the draft: the exact id is in what the model reads, and the card goes to that id, whatever the tag calls it', async () => {
    const t = await setup();
    const text = withChannelIds('Tell #launch the teaser goes out Monday', [{ id: 'C2', name: 'launch' }]);
    expect(text).toBe('Tell <#C2|launch> the teaser goes out Monday');
    const { generate } = await import('./ai');
    const echoTag = async (_ctx: unknown, messages: unknown) => {
      const tag = /<#[CG][A-Z0-9]+\|[^>]*>/.exec(JSON.stringify(messages))![0];
      return { text: call({ to: tag, text: 'Teaser goes out Monday' }), claude: true, finish: 'stop', cost: 0 } as never;
    };
    vi.mocked(generate).mockImplementationOnce(echoTag);
    const { reply } = await ask(t, text, '{"reply": "Ready for #launch. Press Send."}');
    const [system] = vi.mocked(generate).mock.calls.at(-2)![1] as { content: string }[];
    expect(system!.content).toContain('shows as <#C…|name>: it\'s the exact channel they picked');
    expect(reply.cards).toMatchObject([{ kind: 'slack', state: 'drafted', draft: { to: '#launch', text: 'Teaser goes out Monday', target: { kind: 'channel', id: 'C2' } } }]);
    await t.action(api.agent.sendSlackCard, { messageId: reply._id, cardId: reply.cards[0]!.id, sendKey: reply.cards[0]!.draft!.sendKey! });
    expect(posts().map((s) => s.params.channel)).toEqual(['C2']);

    vi.mocked(generate).mockImplementationOnce(echoTag);
    const renamed = await ask(t, 'Tell <#C1|ops-old-name> the deploy is done', '{"reply": "Ready."}');
    expect(renamed.reply.cards).toMatchObject([{ draft: { to: '#team-operations', target: { kind: 'channel', id: 'C1' } } }]);
  });
});

describe('the # picker’s channel list', () => {
  it('lists the channels you’re in, public and private, with a lock flag and nothing archived', async () => {
    const t = await setup();
    expect(await t.action(api.inbox.slackChannels, {})).toEqual({ channels: [{ id: 'C2', name: 'launch', private: true }, { id: 'C1', name: 'team-operations' }] });
    expect(sent.map((s) => [s.method, s.params.types])).toEqual([['users.conversations', 'public_channel,private_channel']]);
  });

  it('a connection granted without groups:read lists public channels only and says so, without asking for private ones', async () => {
    const t = await setup({ scope: USER_SCOPES.filter((s) => s !== 'groups:read').join(',') });
    expect(await t.action(api.inbox.slackChannels, {})).toEqual({ channels: [{ id: 'C1', name: 'team-operations' }], noPrivate: true });
    expect(sent.map((s) => s.params.types)).toEqual(['public_channel']);
  });

  it('when Slack refuses private channels anyway, it falls back to public ones', async () => {
    const t = await setup();
    noGroups = true;
    expect(await t.action(api.inbox.slackChannels, {})).toEqual({ channels: [{ id: 'C1', name: 'team-operations' }], noPrivate: true });
  });

  it('with no Slack row of its own it lists nothing and calls nobody', async () => {
    const t = await setup({ token: '' });
    expect(await t.action(api.inbox.slackChannels, {})).toEqual({ channels: [] });
    expect(sent).toEqual([]);
  });
});

describe('Inbox replies', () => {
  it('post in the thread as you with plain text: no blocks, so no Sent using line', async () => {
    await reply(direct('xoxp-own'), { channel: 'C1', threadTs: '1763550000.000200' }, 'On it');
    expect(sent).toEqual([{ host: 'slack.com', method: 'chat.postMessage', auth: 'Bearer xoxp-own', params: { channel: 'C1', thread_ts: '1763550000.000200', text: 'On it' } }]);
  });
});

describe('Slack scopes', () => {
  it('the connect URL asks for exactly the manifest’s user scopes, and the app has no bot', () => {
    const manifest = readFileSync(new URL('../docs/slack-app-manifest.yml', import.meta.url), 'utf8');
    const user = manifest.split('\n    user:\n')[1]!.split('\nsettings:')[0]!.split('\n').filter((l) => /^ {6}- /.test(l)).map((l) => l.trim().slice(2));
    expect(user).toEqual([...USER_SCOPES]);
    expect(manifest).not.toMatch(/^\s+bot:/m);
    expect(manifest).not.toMatch(/bot_user/);
    vi.stubEnv('CONVEX_SITE_URL', 'https://kepler-test.convex.site');
    const url = new URL(authorizeUrl('s', 'cid'));
    expect(url.searchParams.get('user_scope')).toBe(ALL);
    expect(url.searchParams.get('scope')).toBeNull();
  });
});
