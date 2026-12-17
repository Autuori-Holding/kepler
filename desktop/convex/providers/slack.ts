import { plainText, slackLinkLabels } from '../../src/shared/markdown';
import { signedBlocks, type SlackTarget } from '../../src/shared/slackSend';
import { bearer, challengeParams, clip, compact, expiresAt, form, ProviderError, redirectUri, request, requireCredentials, type Connected, type InboxInput, type ProviderFile, type ReactionInput, type Tokens } from './shared';

const DAY = 86_400_000;
/** How many resolved Slack users a connection remembers between syncs. */
const USER_CACHE = 300;
/** How far back sync looks at your own messages: threads you joined, and reactions to what you wrote. */
const OWN_DAYS = 3;

/**
 * The user scopes Kepler's own Slack app asks for, the same list as docs/slack-app-manifest.yml. The token lives only in
 * this deployment. There is no bot, so no bot scopes. im:write opens a DM to send a new message to a person.
 */
export const USER_SCOPES = ['search:read', 'users:read', 'channels:read', 'groups:read', 'files:read', 'files:write', 'chat:write', 'im:write', 'channels:history', 'groups:history', 'im:history', 'mpim:history', 'reactions:write', 'emoji:read'] as const;

export function authorizeUrl(state: string, clientId: string, challenge?: string): string {
  const q = new URLSearchParams({ client_id: clientId, user_scope: USER_SCOPES.join(','), redirect_uri: redirectUri('slack'), state, ...challengeParams(challenge) });
  return `https://slack.com/oauth/v2/authorize?${q}`;
}

/**
 * How Kepler reaches Slack: `direct` with Kepler's own Slack token. `web` answers one Slack Web API method in Slack's own
 * shape ({ ok, error, … }), so tests can stand in for Slack.
 */
export interface SlackApi {
  web(method: string, params: Record<string, unknown>): Promise<any>;
}

/** Slack's file host: the only URL Kepler sends a Slack token to outside slack.com/api. */
export const SLACK_FILE = /^https:\/\/files\.slack\.com\//;

/** Methods Slack takes as a JSON POST; files.getUploadURLExternal takes a form, and the rest are GETs. */
const JSON_POSTS = new Set(['conversations.open', 'conversations.mark', 'chat.postMessage', 'chat.update', 'chat.delete', 'reactions.add', 'reactions.remove', 'files.completeUploadExternal']);

export function direct(token: string): SlackApi {
  return {
    web: (method, params) => {
      const url = `https://slack.com/api/${method}`;
      const body = compact({ ...params });
      if (JSON_POSTS.has(method)) return request('Slack', url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8' }, body: JSON.stringify(body) });
      const q = new URLSearchParams(Object.entries(body).map(([k, v]): [string, string] => [k, String(v)]));
      if (method === 'files.getUploadURLExternal') return request('Slack', url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded' }, body: q.toString() });
      return request('Slack', `${url}?${q}`, bearer(token));
    },
  };
}

async function api(s: SlackApi, method: string, params: Record<string, unknown>): Promise<any> {
  const r = await s.web(method, params);
  if (!r?.ok) throw new ProviderError(`Slack ${method}: ${r?.error ?? 'request failed'}`, 200);
  return r;
}

export async function exchange(code: string, verifier?: string): Promise<Connected> {
  const { clientId, clientSecret } = requireCredentials('slack');
  const r = await request('Slack', 'https://slack.com/api/oauth.v2.access', form({ client_id: clientId, client_secret: clientSecret, code, redirect_uri: redirectUri('slack'), ...(verifier ? { code_verifier: verifier } : {}) }));
  if (!r?.ok) throw new ProviderError(`Slack: ${r?.error ?? 'authorization failed'}`, 200);
  const u = r.authed_user ?? {};
  if (!u.access_token) throw new ProviderError('Slack: no user token was granted', 200);
  return compact({
    accountId: `${r.team?.id}:${u.id}`,
    label: r.team?.name ?? 'Slack',
    accessToken: u.access_token,
    refreshToken: u.refresh_token,
    expiresAt: expiresAt(u.expires_in),
    scope: u.scope,
    meta: { userId: u.id, teamId: r.team?.id, users: {} },
  });
}

/** Revokes the user token Kepler holds (auth.revoke), so it stops working at Slack too. */
export async function revoke(t: Tokens): Promise<void> {
  const r = await request('Slack', 'https://slack.com/api/auth.revoke', { method: 'POST', headers: { Authorization: `Bearer ${t.accessToken}` } });
  if (!r?.ok) throw new ProviderError(`Slack auth.revoke: ${r?.error ?? 'request failed'}`, 200);
}

/** Only used when the Slack app has token rotation turned on. */
export async function refresh(refreshToken: string): Promise<Tokens> {
  const { clientId, clientSecret } = requireCredentials('slack');
  const r = await request('Slack', 'https://slack.com/api/oauth.v2.access', form({ client_id: clientId, client_secret: clientSecret, grant_type: 'refresh_token', refresh_token: refreshToken }));
  if (!r?.ok) throw new ProviderError(`Slack: ${r?.error ?? 'token refresh failed'}`, 200);
  const t = r.authed_user?.access_token ? r.authed_user : r;
  return compact({ accessToken: t.access_token, refreshToken: t.refresh_token ?? refreshToken, expiresAt: expiresAt(t.expires_in) });
}

/** A message's hosted images (at most 4): the original when it's under 4 MB, else its largest thumbnail. */
export function imageFiles(files: any[] | undefined): ProviderFile[] | undefined {
  const out = (files ?? [])
    .filter((f) => String(f?.mimetype ?? '').startsWith('image/') && !f.is_external && f.mode !== 'tombstone')
    .slice(0, 4)
    .flatMap((f): ProviderFile[] => {
      const size = f.url_private && (f.size ?? 0) < 4_000_000 ? undefined : [1024, 960, 720, 480, 360].find((n) => f[`thumb_${n}`]);
      const src = size ? f[`thumb_${size}`] : f.url_private;
      if (!src) return [];
      return [compact({ id: String(f.id), src, width: size ? f[`thumb_${size}_w`] ?? f.original_w : f.original_w, height: size ? f[`thumb_${size}_h`] ?? f.original_h : f.original_h, size: size ? undefined : f.size })];
    });
  return out.length ? out : undefined;
}

/**
 * Where a reply goes: the item's thread, or a new thread under a top-level message. Inbox ids are
 * "<team>:<user>:<channel>:<ts>"; a DM conversation's is "<team>:<user>:<channel>:dm" and its replies go
 * straight into the conversation (or the thread its latest message was in).
 */
export function replyTarget(externalId: string, url: string): { channel: string; threadTs?: string } | null {
  const [, , channel, ts] = externalId.split(':');
  if (!channel || !ts) return null;
  let thread: string | null = null;
  try {
    thread = new URL(url).searchParams.get('thread_ts');
  } catch {
    thread = null;
  }
  return ts === DM ? compact({ channel, threadTs: thread ?? undefined }) : { channel, threadTs: thread || ts };
}

/** The ts slot of a DM conversation item's externalId. */
export const DM = 'dm';
/** What ends a reaction item's externalId ("<team>:<user>:<channel>:<ts>:reactions"), so it never collides with the message's own item. */
export const REACTIONS = 'reactions';

/** The message ts (or "dm") an item's externalId names. */
export const messageTs = (externalId: string): string => externalId.replace(new RegExp(`:${REACTIONS}$`), '').split(':').pop() ?? '';

/** Turns "@Name" for each picked person into Slack's <@U…> mention, longest names first. */
export function withMentions(text: string, people: { id: string; name: string }[]): string {
  return [...people].sort((a, b) => b.name.length - a.name.length).reduce((t, p) => t.split(`@${p.name}`).join(`<@${p.id}>`), text);
}

/** Posts as the user (needs the chat:write user scope), in the thread when there is one, and returns the new message's ts. */
export async function reply(s: SlackApi, to: { channel: string; threadTs?: string }, text: string, people: { id: string; name: string }[] = []): Promise<string> {
  const r = await s.web('chat.postMessage', { channel: to.channel, thread_ts: to.threadTs, text: withMentions(text, people) });
  if (!r?.ok) throw new ProviderError(r?.error === 'missing_scope' ? 'Add the chat:write user scope to the Slack app, then reconnect Slack in Settings' : `Slack: ${r?.error ?? 'reply failed'}`, 200);
  return String(r.ts);
}

/** `real` is the full name when Slack shows a different display name. */
export interface Person { id: string; name: string; real?: string; avatar?: string }

const CHANNEL_ID = /^[CG][A-Z0-9]+$/, PERSON_ID = /^[UW][A-Z0-9]+$/;

/**
 * The channels you're a member of, public and private, A to Z. Only channels: listing DMs would need im:read, which
 * Kepler doesn't ask for, and a person is reached through `people` instead. `withPrivate` false asks for public ones
 * only, for a token without groups:read, which Slack refuses the whole list for.
 */
export async function channels(s: SlackApi, withPrivate = true): Promise<SlackTarget[]> {
  const out: SlackTarget[] = [];
  let cursor = '';
  for (let page = 0; page < 10; page++) {
    const r = await api(s, 'users.conversations', { types: withPrivate ? 'public_channel,private_channel' : 'public_channel', exclude_archived: 'true', limit: '200', ...(cursor ? { cursor } : {}) });
    for (const ch of r.channels ?? []) if (CHANNEL_ID.test(String(ch.id)) && !ch.is_archived) out.push(compact({ kind: 'channel' as const, id: ch.id, name: ch.name, private: ch.is_private ? true : undefined }));
    cursor = r.response_metadata?.next_cursor ?? '';
    if (!cursor) break;
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Posts a message Kepler Agent wrote as you: into a channel, or into your DM with a person, which conversations.open finds
 * or starts (im:write). Slack draws the text with Sent using Kepler under it (signedBlocks); `text` stays the plain
 * fallback notifications show. Returns where it went, its ts and its link.
 */
export async function send(s: SlackApi, to: Pick<SlackTarget, 'kind' | 'id'>, text: string): Promise<{ channel: string; ts: string; permalink?: string }> {
  if (to.kind === 'channel' ? !CHANNEL_ID.test(to.id) : !PERSON_ID.test(to.id)) throw new ProviderError('Pick a channel or a person to send to', 400);
  let channel = to.id;
  if (to.kind === 'person') {
    const r = await s.web('conversations.open', { users: to.id });
    if (!r?.ok) throw new ProviderError(r?.error === 'missing_scope' ? 'Reconnect Slack in Settings so Kepler can start DMs (it needs the im:write scope)' : `Slack: ${r?.error ?? 'couldn’t open the DM'}`, 200);
    channel = String(r.channel?.id ?? '');
  }
  const r = await s.web('chat.postMessage', { channel, text, blocks: signedBlocks(text) });
  if (!r?.ok) throw new ProviderError(r?.error === 'missing_scope' ? 'Add the chat:write user scope to the Slack app, then reconnect Slack in Settings' : `Slack: ${r?.error ?? 'send failed'}`, 200);
  const ts = String(r.ts);
  const link = await s.web('chat.getPermalink', { channel, message_ts: ts }).catch(() => null);
  return compact({ channel, ts, permalink: link?.ok ? String(link.permalink) : undefined });
}

/** Everyone in the workspace who can be @mentioned (no deactivated accounts), its apps' bots too when `bots` is set. */
export async function people(s: SlackApi, bots = false): Promise<Person[]> {
  const out: Person[] = [];
  let cursor = '';
  for (let page = 0; page < 10; page++) {
    const r = await api(s, 'users.list', { limit: '200', ...(cursor ? { cursor } : {}) });
    for (const u of r.members ?? []) {
      if (u.deleted || (u.is_bot && !bots) || u.id === 'USLACKBOT') continue;
      const name = u.profile?.display_name || u.real_name || u.name;
      out.push(compact({ id: u.id, name, real: u.real_name && u.real_name !== name ? u.real_name : undefined, avatar: u.profile?.image_48 }));
    }
    cursor = r.response_metadata?.next_cursor ?? '';
    if (!cursor) break;
  }
  return out;
}

/**
 * Everyone a task can be given to: the workspace's people, then people from other organizations in its shared
 * (Slack Connect) channels. The shared ones need channels:read and groups:read; without them it's the workspace alone.
 */
export async function everyone(s: SlackApi): Promise<Person[]> {
  const out = await people(s), have = new Set(out.map((p) => p.id));
  const shared: string[] = [];
  try {
    let cursor = '';
    for (let page = 0; page < 10; page++) {
      const r = await api(s, 'conversations.list', { types: 'public_channel,private_channel', exclude_archived: 'true', limit: '1000', ...(cursor ? { cursor } : {}) });
      for (const ch of r.channels ?? []) if (ch.is_ext_shared && ch.is_member) shared.push(ch.id);
      cursor = r.response_metadata?.next_cursor ?? '';
      if (!cursor) break;
    }
  } catch {
    return out;
  }
  const guests = new Set<string>();
  for (const channel of shared.slice(0, 40)) {
    const r = await api(s, 'conversations.members', { channel, limit: '1000' }).catch(() => null);
    for (const id of (r?.members ?? []) as string[]) if (!have.has(id)) guests.add(id);
  }
  const found = await Promise.all([...guests].slice(0, 200).map((user) => api(s, 'users.info', { user }).then((r) => r.user, () => null)));
  for (const u of found) {
    if (!u || u.deleted || u.is_bot) continue;
    out.push(compact({ id: u.id, name: u.profile?.display_name || u.real_name || u.name, avatar: u.profile?.image_48 }));
  }
  return out;
}

export interface ThreadMessage {
  ts: string;
  author: string;
  authorAvatar?: string;
  text: string;
  /** The text is Markdown (an AI app's reply), so it renders rich. */
  md?: boolean;
  files: number;
  mine?: boolean;
  /** The author's Slack id (people only, not apps), so a shared channel's guests can be @mentioned. */
  user?: string;
  /** The message in Slack. */
  url?: string;
  attachments?: Attachment[];
  reactions?: Reaction[];
  /** Changed after it was posted; shows "(edited)" the way Slack does. */
  edited?: boolean;
  /** Yours, and the token may edit and delete it (see `canEdit`). */
  editable?: boolean;
}
/**
 * A file on a message. Images carry proxied `thumb`/`full` URLs (Slack's own need the user's token); other files open in Slack.
 * `stream` is a video's signed Kepler URL for its Slack file (served by /slack/file), which plays with no Slack token.
 */
export interface Attachment { id: string; name: string; kind: 'image' | 'video' | 'file'; thumb?: string; full?: string; width?: number; height?: number; size?: number; url?: string; stream?: string }
/**
 * `image` is set for custom workspace emoji; standard names map to emoji in the apps. `users` are who reacted (Slack ids,
 * as many as Slack lists); `names` are those people besides you, by name, filled in when messages load to be shown.
 */
export interface Reaction { name: string; count: number; mine?: boolean; image?: string; users?: string[]; names?: string[] }

/** How thread messages link out and load files: the workspace's web address, the channel, and a signer for file URLs. */
export interface MessageContext { base: string; channel: string; sign: (url: string) => Promise<string>; emoji?: Map<string, string>; canEdit?: boolean }

/** The whole thread a message sits in, oldest first (needs the *:history user scopes). */
export async function thread(s: SlackApi, to: { channel: string; threadTs: string }, known: SlackUsers, me?: string, cx?: MessageContext): Promise<{ messages: ThreadMessage[]; users: SlackUsers }> {
  const r = await api(s, 'conversations.replies', { channel: to.channel, ts: to.threadTs, limit: '200' });
  return messagesOf(s, r.messages ?? [], known, me, cx);
}

/** A DM conversation's latest messages, oldest first. */
export async function history(s: SlackApi, channel: string, known: SlackUsers, me?: string, cx?: MessageContext): Promise<{ messages: ThreadMessage[]; users: SlackUsers }> {
  const r = await api(s, 'conversations.history', { channel, limit: '40' });
  const raw = (r.messages ?? []).filter((m: any) => !m.subtype || KEEP.has(m.subtype)).reverse();
  return messagesOf(s, raw, known, me, cx);
}

/** How many lookups one read runs at once (reactions, people, files), so opening a conversation doesn't wait on them one by one. */
const LOOKUPS = 5;

/** Runs `work` on every item, LOOKUPS at a time. */
async function inParallel<T>(items: readonly T[], work: (item: T) => Promise<unknown>): Promise<void> {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(LOOKUPS, queue.length) }, async () => {
    while (queue.length) await work(queue.shift()!);
  }));
}

/**
 * Uploads files into a conversation (or its thread) with `text` as their message, using Slack's external
 * upload flow (needs the files:write user scope).
 */
export async function upload(s: SlackApi, to: { channel: string; threadTs?: string }, text: string, files: { name: string; blob: Blob }[], people: { id: string; name: string }[] = []): Promise<void> {
  const ids: { id: string; title: string }[] = [];
  for (const f of files) {
    const r = await s.web('files.getUploadURLExternal', { filename: f.name, length: String(f.blob.size) });
    if (!r?.ok) throw new ProviderError(r?.error === 'missing_scope' ? 'Reconnect Slack in Settings to allow attachments' : `Slack: ${r?.error ?? 'upload failed'}`, 200);
    const put = await fetch(r.upload_url, { method: 'POST', body: f.blob });
    if (!put.ok) throw new ProviderError(`Slack upload ${put.status}`, put.status);
    ids.push({ id: r.file_id, title: f.name });
  }
  const done = await s.web('files.completeUploadExternal', { files: ids, channel_id: to.channel, thread_ts: to.threadTs, initial_comment: text ? withMentions(text, people) : undefined });
  if (!done?.ok) throw new ProviderError(`Slack: ${done?.error ?? 'upload failed'}`, 200);
}

/** Moves your read cursor in a conversation to `ts`, so Slack shows it read up to there (im:write for a DM, mpim:write for a group DM). */
export async function markRead(s: SlackApi, channel: string, ts: string): Promise<void> {
  await api(s, 'conversations.mark', { channel, ts });
}

/** Adds or removes your reaction (needs the reactions:write user scope). */
export async function react(s: SlackApi, channel: string, ts: string, name: string, on: boolean): Promise<void> {
  const r = await s.web(`reactions.${on ? 'add' : 'remove'}`, { channel, timestamp: ts, name });
  if (r?.ok || r?.error === 'already_reacted' || r?.error === 'no_reaction') return;
  throw new ProviderError(r?.error === 'missing_scope' ? 'Reconnect Slack in Settings to allow reactions' : `Slack: ${r?.error ?? 'reaction failed'}`, 200);
}

/** What chat.update and chat.delete need on a user token, for your own messages. */
export const EDIT_SCOPE = 'chat:write';
export const EDIT_SCOPE_HINT = `Reconnect Slack in Settings to allow editing and deleting (it needs the ${EDIT_SCOPE} user scope)`;

/** Whether the token's granted scopes allow editing your messages; a connection that never recorded its scopes is let through, and Slack's own missing_scope says otherwise. */
export const canEdit = (scope: string | undefined): boolean => scope === undefined || scope.split(/[ ,]/).includes(EDIT_SCOPE);

/** Whether a raw Slack message is the connected user's own: posted by them (from Slack or through Kepler), not by an app. */
export const ownMessage = (m: any, me: string | undefined): boolean => Boolean(me && m?.user === me && !m.subtype?.startsWith('bot'));

/** The people a message's text already @mentions, so an edit keeps them as real mentions. */
export const mentionsIn = (text: string, users: SlackUsers): { id: string; name: string }[] =>
  [...new Set([...String(text ?? '').matchAll(/<@([UW][A-Z0-9]+)/g)].map((m) => m[1]!))].flatMap((id) => (users[id] ? [{ id, name: users[id]!.name }] : []));

/** One message as Slack has it now, from its thread or its conversation; null when it's gone. */
export async function message(s: SlackApi, channel: string, ts: string): Promise<any | null> {
  const r = await api(s, 'conversations.replies', { channel, ts, limit: '200' }).catch(() => null);
  const hit = (r?.messages ?? []).find((m: any) => String(m.ts) === ts);
  if (hit) return hit;
  const h = await api(s, 'conversations.history', { channel, latest: ts, oldest: ts, inclusive: 'true', limit: '1' }).catch(() => null);
  return (h?.messages ?? []).find((m: any) => String(m.ts) === ts) ?? null;
}

const changeError = (error: string | undefined, verb: 'edit' | 'delete'): string =>
  error === 'missing_scope' ? EDIT_SCOPE_HINT
  : error === 'cant_update_message' || error === 'cant_delete_message' ? `Slack only lets you ${verb} your own messages`
  : error === 'edit_window_closed' ? 'This workspace no longer lets you edit that message'
  : error === 'message_not_found' ? 'That message is already gone from Slack'
  : `Slack: ${error ?? `${verb} failed`}`;

/** Replaces your message's text (chat.update; text without blocks drops the old blocks, and Slack marks it edited). */
export async function update(s: SlackApi, channel: string, ts: string, text: string, people: { id: string; name: string }[] = []): Promise<void> {
  const r = await s.web('chat.update', { channel, ts, text: withMentions(text, people) });
  if (!r?.ok) throw new ProviderError(changeError(r?.error, 'edit'), 200);
}

/** Deletes your message (chat.delete). */
export async function remove(s: SlackApi, channel: string, ts: string): Promise<void> {
  const r = await s.web('chat.delete', { channel, ts });
  if (!r?.ok) throw new ProviderError(changeError(r?.error, 'delete'), 200);
}

/**
 * The workspace's custom emoji as [name, image] pairs, with aliases resolved (needs emoji:read; empty without it). An
 * entry with no name or no image URL is left out and counted in one warning, so it can't fail the sync that stores the
 * rest; past EMOJI_MAX (Convex's array limit) the rest are left out the same way.
 */
export async function customEmoji(s: SlackApi): Promise<EmojiPairs> {
  const r = await api(s, 'emoji.list', {}).catch(() => null);
  const raw: Record<string, unknown> = r?.emoji ?? {};
  const out: EmojiPairs = [];
  const skipped: string[] = [];
  for (const [name, value] of Object.entries(raw)) {
    const target = typeof value === 'string' && value.startsWith('alias:') ? raw[value.slice(6)] : value;
    if (target === undefined || (typeof target === 'string' && target.startsWith('alias:'))) continue;
    if (name && typeof target === 'string' && /^https?:\/\//.test(target) && out.length < EMOJI_MAX) out.push([name, target]);
    else skipped.push(name);
  }
  if (skipped.length) console.warn(`slack: left out ${skipped.length} custom emoji Kepler can't show (no name or image, or past ${EMOJI_MAX}): ${skipped.slice(0, 5).map((n) => JSON.stringify(n.slice(0, 40))).join(', ')}`);
  return out;
}

/** Custom emoji names may hold any character (Slack allows "jä"), and a Convex object key only non-control ASCII, so they're stored as pairs. */
export type EmojiPairs = [name: string, image: string][];

/** Convex's limit on an array's length. */
const EMOJI_MAX = 8192;

/** A connection's custom emoji, name → image: `emojiList`, or the `emoji` record meta held before it. */
export const customEmojiOf = (m: SlackMeta | undefined): Map<string, string> => new Map(m?.emojiList ?? Object.entries(m?.emoji ?? {}));

/** Whether Convex takes `k` as an object key: 1 to 1024 non-control ASCII characters, not starting with "$". */
export const storableKey = (k: string): boolean => /^(?!\$)[\x20-\x7e]{1,1024}$/.test(k);

/** Message subtypes that are real messages; the rest (joins, edits, deletions) are skipped. */
const KEEP = new Set(['file_share', 'thread_broadcast', 'bot_message', 'me_message']);

/** Resolves the people and bots in `raw` and maps it to thread messages. */
async function messagesOf(s: SlackApi, raw: any[], known: SlackUsers, me?: string, cx?: MessageContext): Promise<{ messages: ThreadMessage[]; users: SlackUsers }> {
  const users: SlackUsers = { ...known };
  const ids = new Set<string>();
  for (const m of raw) {
    if (m.user) ids.add(m.user);
    for (const [, id] of String(m.text ?? '').matchAll(/<@([UW][A-Z0-9]+)/g)) ids.add(id);
  }
  const files = new Map<any, Attachment[] | undefined>();
  await Promise.all([
    inParallel([...ids].filter((id) => !users[id]), (id) => knowUser(s, users, id, raw.find((m) => m.user === id)?.user_profile)),
    cx ? inParallel(raw.filter((m) => m.files?.length), async (m) => files.set(m, await attachmentsOf(s, m.files, cx.sign))) : undefined,
  ]);
  if (cx) await inParallel([...new Set(raw.flatMap((m) => (m.reactions ?? []).flatMap((r: any) => (r.users ?? []).map(String))))].filter((id) => !users[id]), (id) => knowUser(s, users, id));
  const bots = new Map<string, string | undefined>();
  for (const m of raw) {
    if (!m.bot_id || bots.has(m.bot_id) || avatarOf(m, users)) continue;
    const icons = (await api(s, 'bots.info', { bot: m.bot_id }).catch(() => null))?.bot?.icons;
    bots.set(m.bot_id, icons?.image_48 ?? icons?.image_72 ?? icons?.image_36);
  }
  const messages: ThreadMessage[] = [];
  for (const m of raw) {
    const ts = String(m.ts);
    messages.push(compact({
      ts,
      author: authorOf(m, users),
      authorAvatar: avatarOf(m, users) || bots.get(m.bot_id),
      text: plain(textOf(m).text, users),
      md: textOf(m).md,
      files: (m.files ?? []).length,
      mine: Boolean(me && m.user === me) || undefined,
      edited: m.edited ? true : undefined,
      editable: (cx?.canEdit && ownMessage(m, me)) || undefined,
      user: m.user && !m.bot_id ? String(m.user) : undefined,
      url: cx?.base ? `${cx.base}/archives/${cx.channel}/p${ts.replace('.', '')}${m.thread_ts && m.thread_ts !== ts ? `?thread_ts=${m.thread_ts}&cid=${cx.channel}` : ''}` : undefined,
      attachments: files.get(m),
      reactions: m.reactions?.length
        ? m.reactions.map((r: any) => {
            const who: string[] = (r.users ?? []).map(String);
            return compact({
              name: String(r.name),
              count: Number(r.count) || who.length,
              mine: (me && who.includes(me)) || undefined,
              image: cx?.emoji?.get(String(r.name).split('::')[0]!),
              users: who,
              names: cx ? who.filter((u) => u !== me && users[u]).map((u) => users[u]!.name) : undefined,
            });
          })
        : undefined,
    }));
  }
  return { messages, users };
}

/** A message's files as attachments. A file listed without its Slack URLs is read with files.info. */
async function attachmentsOf(s: SlackApi, files: any[] | undefined, sign: (url: string) => Promise<string>): Promise<Attachment[] | undefined> {
  const out: Attachment[] = [];
  for (const listed of (files ?? []).filter((f) => f?.mode !== 'tombstone' && f?.id).slice(0, 10)) {
    const mime = String(listed.mimetype ?? '');
    const kind = mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : 'file';
    const hosted = !listed.url_private && !listed.is_external && kind !== 'file';
    const f = hosted ? (await api(s, 'files.info', { file: String(listed.id) }).catch(() => null))?.file ?? listed : listed;
    const thumbSrc = kind === 'image' ? f.thumb_480 ?? f.thumb_360 ?? f.url_private : kind === 'video' ? f.thumb_video : undefined;
    const fullSrc = kind === 'image' ? ((f.size ?? 0) < 6_000_000 ? f.url_private : f.thumb_1024 ?? f.thumb_720) ?? thumbSrc : undefined;
    const streamSrc = kind === 'video' ? f.mp4 ?? f.url_private : undefined;
    out.push(compact({
      id: String(f.id),
      name: kind !== 'file' && !thumbSrc ? `View in Slack: ${f.title || f.name || 'File'}` : String(f.title || f.name || 'File'),
      kind: kind as Attachment['kind'],
      thumb: thumbSrc && !f.is_external ? await sign(thumbSrc) : undefined,
      full: fullSrc && !f.is_external ? await sign(fullSrc) : undefined,
      width: f.original_w ?? f.thumb_video_w,
      height: f.original_h ?? f.thumb_video_h,
      size: f.size,
      url: f.permalink,
      stream: streamSrc && !f.is_external ? await sign(streamSrc) : undefined,
    }));
  }
  return out.length ? out : undefined;
}

/**
 * Who to picture for a message: a per-message icon override, else the person who posted it (also when they
 * posted through an app like Kepler), else the bot's own icon.
 */
const avatarOf = (m: any, users: SlackUsers): string | undefined => {
  const icon = (i: any) => i?.image_48 ?? i?.image_72 ?? i?.image_36 ?? i?.image_64;
  return icon(m.icons) ?? (m.user ? users[m.user]?.avatar : undefined) ?? icon(m.user_profile) ?? icon(m.bot_profile?.icons);
};

/**
 * Who wrote a message: the person as Kepler knows them, else the profile Slack attached to the message (the only name
 * for a Slack Connect user users.info can't read), else the app that posted it, and only then their bare id.
 */
export const authorOf = (m: any, users: SlackUsers): string =>
  (m.user && users[m.user]?.name) || profileName(m.user_profile) || m.username || m.bot_profile?.name || m.user || 'Slack';

const profileName = (p: any): string | undefined => p?.display_name || p?.real_name || p?.name || undefined;

export type SlackUsers = Record<string, { name: string; avatar?: string }>;
/**
 * `reactionsAt`: when sync first looked at reactions to your messages (until then they're recorded quietly). `emojiList`:
 * the custom emoji (customEmoji); `emoji` is the name → image record syncs wrote before it, read until a sync writes the list.
 */
export interface SlackMeta { userId: string; teamId: string; users?: SlackUsers; emojiList?: EmojiPairs; emoji?: Record<string, string>; emojiAt?: number; reactionsAt?: number }

/** You on this Slack connection, as Kepler names you on your own messages: your name and picture, once the sync knows them. */
export const selfOf = (meta: Partial<SlackMeta> | undefined): { name: string; avatar?: string } | undefined => (meta?.userId ? meta.users?.[meta.userId] : undefined);

/** Slack mrkdwn to plain text, with user mentions resolved to names. */
/** One rich_text block as Markdown, keeping mentions and links in Slack's <…> form for plain() to resolve. */
function richMd(block: any): string {
  const inline = (els: any[] = []) =>
    els.map((e) => {
      if (e.type === 'link') return e.text ? '[' + e.text + '](' + e.url + ')' : String(e.url ?? '');
      if (e.type === 'user') return '<@' + e.user_id + '>';
      if (e.type === 'channel') return '<#' + e.channel_id + '|>';
      if (e.type === 'emoji') return ':' + e.name + ':';
      if (e.type === 'broadcast') return '<!' + e.range + '>';
      const t = String(e.text ?? '');
      if (!t.trim()) return t;
      const lead = t.match(/^\s*/)![0], tail = t.match(/\s*$/)![0], core = t.trim();
      const wrap = e.style?.code ? '`' : e.style?.bold ? '**' : e.style?.italic ? '*' : '';
      return lead + wrap + core + wrap + tail;
    }).join('');
  return (block.elements ?? []).map((el: any) => {
    if (el.type === 'rich_text_list') return (el.elements ?? []).map((it: any, i: number) => '  '.repeat(el.indent ?? 0) + (el.style === 'ordered' ? (i + 1) + '. ' : '- ') + inline(it.elements).trim()).join('\n');
    if (el.type === 'rich_text_preformatted') return '```\n' + inline(el.elements) + '\n```';
    if (el.type === 'rich_text_quote') return '> ' + inline(el.elements);
    return inline(el.elements).replace(/\n+$/, '');
  }).join('\n').trim();
}

/**
 * A message's raw text. Bots (Claude and other AI apps) post Markdown in blocks and leave text as a flattened
 * fallback, so for them the blocks win and md is set; everyone else keeps Slack's own text.
 */
export function textOf(m: any): { text: string; md?: true } {
  const blocks: any[] = m.blocks ?? [];
  const markdown = blocks.filter((b) => b?.type === 'markdown' && b.text).map((b) => String(b.text));
  if (markdown.length) return { text: markdown.join('\n\n'), md: true };
  const rich = blocks.filter((b) => b?.type === 'rich_text');
  if (m.bot_id && rich.length) return { text: rich.map(richMd).join('\n\n'), md: true };
  return { text: String(m.text ?? '') };
}

export function plain(text: string, users: SlackUsers): string {
  return text
    .replace(/<@([UW][A-Z0-9]+)(?:\|([^>]+))?>/g, (_, id, label) => `@${users[id]?.name ?? label ?? id}`)
    .replace(/<#[A-Z0-9]+\|([^>]*)>/g, '#$1')
    .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, '@$1')
    .replace(/<!subteam\^[A-Z0-9]+(?:\|([^>]+))?>/g, (_, label) => label ?? '@group')
    .replace(/<([^|>]+)\|([^>]+)>/g, (all, target: string, label: string) => (/^(https?|mailto):/.test(target) ? all : label))
    .replace(/<([^|>]+)>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

function channelName(c: any): string {
  if (c?.is_im) return 'Direct message';
  if (c?.is_mpim) return 'Group message';
  return c?.name ? `#${c.name}` : 'Slack';
}

/** How long sync, and channel events, keep following the thread of a mention or thread item. */
export const FOLLOW_FOR = 3 * 86_400_000;

/** A channel's name as the Inbox shows it (`#name`), for a message that came as an event and so carries only the channel id. */
export async function channelLabel(s: SlackApi, channel: string): Promise<string> {
  return channelName((await api(s, 'conversations.info', { channel }).catch(() => null))?.channel);
}

/** A message that mentions you, as its Inbox item: from a search match (sync) or a channel event. */
export function mentionItem(m: any, channel: string, users: SlackUsers, context: string, url: string): InboxInput {
  const body = plain(String(m.text ?? ''), users);
  return compact({
    externalId: `${channel}:${m.ts}`,
    kind: 'mention' as const,
    title: clip(body, 140) || 'Mention',
    body,
    author: authorOf(m, users),
    authorAvatar: avatarOf(m, users),
    context,
    url,
    createdAt: Math.round(Number(m.ts) * 1000),
    files: imageFiles(m.files),
  });
}

/**
 * What a channel or private-channel message event (message.channels, message.groups) means for `me`: 'mention' when
 * someone else's message mentions you (what sync's mention search finds), 'reply' when it is someone else's reply in a
 * thread (which matters only in a thread Kepler follows), else null. Edits, deletions and joins are left to sync.
 */
export function channelEvent(m: any, me: string): 'mention' | 'reply' | null {
  if (m?.type !== 'message' || (m.channel_type !== 'channel' && m.channel_type !== 'group') || !m.ts || !m.channel) return null;
  if ((m.subtype && !KEEP.has(m.subtype)) || m.user === me) return null;
  if (String(m.text ?? '').includes(`<@${me}`)) return 'mention';
  return m.thread_ts && m.thread_ts !== m.ts ? 'reply' : null;
}

/** One message from an event as a thread message (author, avatar, plain text), with the people it taught Kepler. */
export async function eventMessage(s: SlackApi, m: any, known: SlackUsers, me?: string): Promise<{ message: ThreadMessage; users: SlackUsers }> {
  const r = await messagesOf(s, [m], known, me);
  return { message: r.messages[0]!, users: r.users };
}

/**
 * Messages from the last 14 days that mention the user in channels, newest first, plus the latest message
 * in each DM conversation from the last 3 days (the Events API delivers DMs live; this catches any it missed).
 */
export async function fetchInbox(s: SlackApi, meta: SlackMeta): Promise<{ items: InboxInput[]; dms: { ts: string; item: InboxInput }[]; users: SlackUsers }> {
  const users: SlackUsers = { ...(meta.users ?? {}) };
  const r = await api(s, 'search.messages', { query: `<@${meta.userId}>`, sort: 'timestamp', sort_dir: 'desc', count: '100' });
  const since = Date.now() - 14 * DAY;
  const dmSearch = await api(s, 'search.messages', { query: 'is:dm -from:me', sort: 'timestamp', sort_dir: 'desc', count: '50' });
  const isDm = (m: any) => Boolean(m.channel?.is_im || m.channel?.is_mpim);
  const matches = (r.messages?.matches ?? []).filter((m: any) => Number(m.ts) * 1000 >= since && m.user !== meta.userId && !isDm(m));
  const latestDm = new Map<string, any>();
  for (const m of dmSearch.messages?.matches ?? []) {
    if (!isDm(m) || m.user === meta.userId || Number(m.ts) * 1000 < Date.now() - 3 * DAY || latestDm.has(m.channel?.id)) continue;
    latestDm.set(m.channel.id, m);
  }
  const ids = new Set<string>();
  for (const m of [...matches, ...latestDm.values()]) {
    if (m.user) ids.add(m.user);
    for (const [, id] of String(m.text ?? '').matchAll(/<@([UW][A-Z0-9]+)/g)) ids.add(id);
  }
  for (const id of ids) await knowUser(s, users, id, [...matches, ...latestDm.values()].find((m) => m.user === id)?.user_profile);
  const items = matches.map((m: any) => mentionItem(m, m.channel?.id, users, channelName(m.channel), m.permalink ?? ''));
  const dms = [...latestDm.values()].filter((m) => !mutedDm(m, users)).map((m) => ({ ts: String(m.ts), item: dmItem(m, m.channel?.id, Boolean(m.channel?.is_mpim), users, m.permalink ?? '') }));
  const keep = Object.entries(users).slice(-USER_CACHE);
  return { items, dms, users: Object.fromEntries(keep) };
}

/** Your own messages from the last three days, newest first (one search). */
export async function ownMessages(s: SlackApi, meta: SlackMeta): Promise<any[]> {
  const r = await api(s, 'search.messages', { query: 'from:me', sort: 'timestamp', sort_dir: 'desc', count: '100' });
  return (r.messages?.matches ?? []).filter((m: any) => m.user === meta.userId && m.channel?.id && Number(m.ts) * 1000 > Date.now() - OWN_DAYS * DAY);
}

const inDm = (m: any) => Boolean(m.channel?.is_im || m.channel?.is_mpim);

/** Channel threads you posted in recently (from `ownMessages`), including old threads you joined with a reply. */
export function participatedThreads(own: any[]): { channel: string; ts: string; context: string; url: string }[] {
  const seen = new Set<string>();
  return own
    .filter((m) => !inDm(m))
    .map((m) => {
      const url = String(m.permalink ?? '');
      let parent: string | null = null;
      try { parent = new URL(url).searchParams.get('thread_ts'); } catch {}
      const ts = String(m.thread_ts || parent || m.ts);
      const rootUrl = url.replace(/\/p\d+(?=[?]|$)/, `/p${ts.replace('.', '')}`);
      return { channel: m.channel.id as string, ts, context: channelName(m.channel), url: rootUrl };
    })
    .filter((m) => {
      const key = `${m.channel}:${m.ts}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 25);
}

/** DM and group DM conversations you wrote in recently, newest first; sync reads their latest messages for reactions. */
export const ownDms = (own: any[], max = 5): string[] => [...new Set(own.filter(inDm).map((m) => String(m.channel.id)))].slice(0, max);

/** The Slack people a reaction item names: who reacted to your messages (not you), and who your messages mention. */
export function reactionPeople(own: any[], found: Map<string, ThreadMessage>, me: string): string[] {
  const ids = new Set<string>();
  for (const m of own) {
    const reactions = found.get(`${m.channel.id}:${m.ts}`)?.reactions;
    if (!reactions?.length) continue;
    for (const r of reactions) for (const u of r.users ?? []) if (u !== me) ids.add(u);
    for (const [, id] of String(m.text ?? '').matchAll(/<@([UW][A-Z0-9]+)/g)) ids.add(id);
  }
  return [...ids];
}

/**
 * Your messages that others reacted to, one item each. `own` comes from `ownMessages`; `found` holds the same
 * messages as conversations.replies/history returned them ("<channel>:<ts>"), which is where reactions are listed.
 * Your own reactions are left out.
 */
export function reactionItems(own: any[], found: Map<string, ThreadMessage>, users: SlackUsers, meta: SlackMeta): ReactionInput[] {
  const out: ReactionInput[] = [];
  const emoji = customEmojiOf(meta);
  for (const m of own) {
    const reactions = (found.get(`${m.channel.id}:${m.ts}`)?.reactions ?? [])
      .map((r) => compact({
        name: r.name,
        image: emoji.get(r.name.split('::')[0]!),
        by: (r.users ?? []).filter((u) => u !== meta.userId).map((u) => compact({ name: users[u]?.name ?? u, avatar: users[u]?.avatar })),
      }))
      .filter((r) => r.by.length);
    if (!reactions.length) continue;
    const body = plain(String(m.text ?? ''), users);
    out.push({
      externalId: `${m.channel.id}:${m.ts}:${REACTIONS}`,
      title: clip(body, 140) || (m.files?.length ? 'Your file' : 'Your message'),
      body,
      context: channelName(m.channel),
      url: String(m.permalink ?? ''),
      postedAt: Math.round(Number(m.ts) * 1000),
      reactions,
    });
  }
  return out;
}

/** Apps whose Slack DMs repeat what Kepler already gets from them directly. */
const MUTED_DM_APPS = new Set(['asana', 'google calendar']);

/** Whether a DM is from an app Kepler already covers (its bot name, or the app user's name). */
export function mutedDm(m: any, users: SlackUsers): boolean {
  const name = String(m.bot_profile?.name ?? m.username ?? (m.user && users[m.user]?.name) ?? '').toLowerCase();
  return MUTED_DM_APPS.has(name);
}

/** A DM conversation as one inbox item, showing its latest message from someone else. */
export function dmItem(m: any, channel: string, group: boolean, users: SlackUsers, url: string): InboxInput {
  const { text, md } = textOf(m), body = plain(text, users);
  return compact({
    externalId: `${channel}:${DM}`,
    kind: 'dm' as const,
    title: clip(md ? plainText(body) : slackLinkLabels(body), 140) || (m.files?.length ? 'Sent a file' : 'Message'),
    body,
    author: authorOf(m, users),
    authorAvatar: avatarOf(m, users),
    context: group ? 'Group message' : 'Direct message',
    url,
    createdAt: Math.round(Number(m.ts) * 1000),
    files: imageFiles(m.files),
  });
}

/**
 * Resolves one Slack user into `users` when not cached: users.info, else `profile`, the profile Slack attached to one of
 * their messages. users.info can't read some Slack Connect users.
 */
export async function knowUser(s: SlackApi, users: SlackUsers, id: string | undefined, profile?: any): Promise<void> {
  if (!id || users[id]) return;
  if (!storableKey(id)) {
    console.warn(`slack: left out a person whose id Kepler can't store: ${JSON.stringify(id.slice(0, 40))}`);
    return;
  }
  const u = (await api(s, 'users.info', { user: id }).catch(() => null))?.user;
  if (u) users[id] = compact({ name: u.profile?.display_name || u.real_name || u.name || id, avatar: u.profile?.image_48 });
  else if (profileName(profile)) users[id] = compact({ name: profileName(profile)!, avatar: profile.image_48 ?? profile.image_72 });
}

/**
 * Who a DM conversation is with, for a row stored before Kepler could name them: the newest message someone else wrote
 * (in `threadTs`'s thread when the row points into one), read the way opening the DM reads it. No text is returned.
 */
export async function dmAuthor(s: SlackApi, meta: SlackMeta, channel: string, threadTs?: string): Promise<{ author: string; authorAvatar?: string } | null> {
  const r = threadTs ? await api(s, 'conversations.replies', { channel, ts: threadTs, limit: '50' }) : await api(s, 'conversations.history', { channel, limit: '20' });
  const theirs = ((r.messages ?? []) as any[]).filter((m) => (m.user || m.username) && m.user !== meta.userId).sort((a, b) => Number(b.ts) - Number(a.ts))[0];
  if (!theirs) return null;
  const users: SlackUsers = { ...(meta.users ?? {}) };
  await knowUser(s, users, theirs.user, theirs.user_profile);
  return compact({ author: authorOf(theirs, users), authorAvatar: avatarOf(theirs, users) });
}

export async function permalink(s: SlackApi, channel: string, ts: string): Promise<string> {
  return (await api(s, 'chat.getPermalink', { channel, message_ts: ts }).catch(() => null))?.permalink ?? '';
}

/** Checks a Slack Events API request's signature (v0, HMAC-SHA256 of "v0:<timestamp>:<body>", within five minutes). */
export async function verifiedEvent(secret: string, timestamp: string | null, signature: string | null, body: string, now = Date.now()): Promise<boolean> {
  if (!timestamp || !/^\d+$/.test(timestamp) || !signature || Math.abs(now / 1000 - Number(timestamp)) > 300) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`v0:${timestamp}:${body}`)));
  const expected = `v0=${[...mac].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
  if (expected.length !== signature.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return diff === 0;
}
