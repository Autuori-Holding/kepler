import { bearer, challengeParams, compact, expiresAt, form, ProviderError, redirectUri, request, requireCredentials, type Connected, type InboxInput, type ReactionInput, type Tokens } from './shared';

const API = 'https://app.asana.com/api/1.0';
const DAY = 86_400_000;
const LIKE_FIELDS = 'likes.user.name,likes.user.photo.image_60x60';
const TASK_FIELDS = `completed,name,notes,permalink_url,created_at,modified_at,due_on,due_at,created_by.name,created_by.photo.image_60x60,memberships.project.name,memberships.section.name,projects.name,${LIKE_FIELDS}`;
const STORY_FIELDS = `created_at,created_by.name,created_by.photo.image_60x60,html_text,text,resource_subtype,is_edited,${LIKE_FIELDS}`;
const COMMENT_FIELDS = 'text,html_text,created_at,created_by.name,created_by.photo.image_60x60';
/** Stories are fetched per task, so cap how many tasks one sync reads. */
const MAX_STORY_TASKS = 40;
const ACTIVITY_DAYS = 3;
/**
 * Liking a comment doesn't change its task's modified_at, so tasks you commented on in the last
 * ACTIVITY_DAYS have their stories read again each sync, the most recent this many.
 */
const MAX_LIKE_TASKS = 10;

export function authorizeUrl(state: string, clientId: string, challenge?: string): string {
  const q = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri('asana'), response_type: 'code', state, ...challengeParams(challenge) });
  return `https://app.asana.com/-/oauth_authorize?${q}`;
}

/** The task an inbox item is about: from "<user>:task:<gid>", or a story item's task permalink. */
export function taskGid(externalId: string, url: string): string | null {
  const own = /:task:(\d+)$/.exec(externalId)?.[1];
  if (own) return own;
  const m = /\/task\/(\d+)|app\.asana\.com\/0\/\d+\/(\d+)/.exec(url);
  return m?.[1] ?? m?.[2] ?? null;
}

/** Comment HTML with each picked person's "@Name" as an Asana mention, longest names first. */
export function commentHtml(text: string, people: { id: string; name: string }[]): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const html = [...people].sort((a, b) => b.name.length - a.name.length).reduce((t, p) => t.split(esc(`@${p.name}`)).join(`<a data-asana-gid="${p.id}"/>`), esc(text));
  return `<body>${html}</body>`;
}

/** One notification in your Asana Inbox: its read state, the story behind it, and the tasks it's about. */
export interface Notification { gid: string; read: boolean; story?: string; tasks: string[] }
/** What an inbox item's Asana notifications are about: a comment's story, or an assigned task. Likes have none. */
export type NotificationRef = { story: string } | { task: string };

export function notificationRef(externalId: string): NotificationRef | null {
  if (/:reaction:/.test(externalId)) return null;
  const story = /:story:(\d+)$/.exec(externalId)?.[1];
  if (story) return { story };
  const task = /:task:(\d+)$/.exec(externalId)?.[1];
  return task ? { task } : null;
}

/** Whether a notification is about the item: the comment's own story, or anything on the assigned task. */
export const about = (n: Pick<Notification, 'story' | 'tasks'>, ref: NotificationRef): boolean => ('story' in ref ? n.story === ref.story : n.tasks.includes(ref.task));

/** The newest page of your (`user`'s) Asana Inbox in a workspace (Notifications API, notifications:read; the default scope covers it). */
export async function notifications(token: string, user: string, workspace: string): Promise<Notification[]> {
  const r = await request('Asana', `${API}/users/${user}/notifications?workspace=${workspace}&limit=100&opt_fields=is_read,story.gid,work_objects.gid`, bearer(token));
  return (r?.data ?? []).map((n: any) => compact({ gid: String(n.gid), read: !!n.is_read, story: n.story?.gid ? String(n.story.gid) : undefined, tasks: (n.work_objects ?? []).map((w: any) => String(w.gid)) }));
}

/** Marks notifications read or unread in your Asana Inbox, 50 to a request (notifications:write). Unread also unarchives one there. */
export async function markNotifications(token: string, user: string, workspace: string, gids: string[], read: boolean): Promise<void> {
  for (let i = 0; i < gids.length; i += 50) {
    await request('Asana', `${API}/users/${user}/notifications/${read ? 'markRead' : 'markUnread'}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: { workspace, notification_gids: gids.slice(i, i + 50) } }),
    });
  }
}

/** A comment the way inbox items carry it; `gid` and `mine` let you edit and delete your own. */
export interface Comment { gid?: string; author: string; authorAvatar?: string; text: string; createdAt: number; mine?: boolean; edited?: boolean }

/** Adds a comment to the task as the user, with real @mentions, and returns it the way inbox items carry comments. */
export async function reply(api: AsanaApi, gid: string, text: string, people: { id: string; name: string }[] = []): Promise<Comment> {
  const s = await api.comment(gid, commentHtml(text, people));
  return compact({ gid: s.gid ? String(s.gid) : undefined, author: s.created_by?.name ?? 'You', authorAvatar: s.created_by?.photo?.image_60x60, text: (s.text ? storyText(s) : text).slice(0, 1000), createdAt: Date.parse(s.created_at) || Date.now(), mine: true });
}

/** One story as Asana has it now (who wrote it, what kind, its text). */
export async function story(token: string, gid: string): Promise<any> {
  return (await request('Asana', `${API}/stories/${gid}?opt_fields=created_by,resource_subtype,html_text,text`, bearer(token)))?.data ?? {};
}

/** Whether a story is a comment the connected user wrote; only those can be edited or deleted. */
export const ownComment = (s: any, userGid: string | undefined): boolean => Boolean(userGid && s?.resource_subtype === 'comment_added' && String(s.created_by?.gid ?? '') === userGid);

/** The people a comment's HTML already @mentions, so an edit keeps them as real mentions. */
export const mentionsIn = (html: string | undefined): { id: string; name: string }[] =>
  [...String(html ?? '').matchAll(/<a\b[^>]*data-asana-gid="(\d+)"[^>]*>@?([^<]*)<\/a>/g)].filter((m) => m[2]!.trim()).map((m) => ({ id: m[1]!, name: m[2]!.trim() }));

/** Rewrites your comment's text and returns what it now reads. */
export async function editComment(token: string, gid: string, text: string, people: { id: string; name: string }[] = []): Promise<string> {
  const r = await request('Asana', `${API}/stories/${gid}?opt_fields=text,html_text`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ data: { html_text: commentHtml(text, people) } }),
  });
  const s = r?.data ?? {};
  return (s.text ? storyText(s) : text).slice(0, 1000);
}

/** Deletes your comment. */
export async function deleteComment(token: string, gid: string): Promise<void> {
  await request('Asana', `${API}/stories/${gid}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
}

/** Attaches a file to the task. */
export async function attach(token: string, gid: string, name: string, blob: Blob): Promise<void> {
  const body = new FormData();
  body.append('parent', gid);
  body.append('file', blob, name);
  await request('Asana', `${API}/attachments`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body });
}

/** Everyone in the user's workspaces who can be @mentioned. */
export async function people(api: AsanaApi, workspaces: Workspace[]): Promise<{ id: string; name: string; avatar?: string }[]> {
  const seen = new Map<string, { id: string; name: string; avatar?: string }>();
  for (const u of await api.users(workspaces)) {
    if (u.name && !seen.has(u.gid)) seen.set(u.gid, compact({ id: String(u.gid), name: u.name, avatar: u.photo?.image_60x60 }));
  }
  return [...seen.values()];
}

interface Workspace { gid: string; name: string }

/** How Kepler reaches Asana: `direct` with Kepler's own Asana token, handing back Asana's own objects. */
export interface AsanaApi {
  me(): Promise<AsanaMeta>;
  /** Tasks assigned to you in one workspace, incomplete or completed since `since`, and modified since then. */
  assigned(ws: Workspace, since: string): Promise<any[]>;
  /** Tasks you follow in one workspace modified since `since`, or none where task search needs a paid plan. */
  followed(ws: Workspace, userGid: string, since: string): Promise<any[]>;
  /** Each task's stories, oldest first. */
  stories(gids: string[]): Promise<Map<string, any[]>>;
  users(workspaces: Workspace[]): Promise<any[]>;
  /** Posts a comment as you and returns the new story. */
  comment(gid: string, html: string): Promise<any>;
}

export function direct(token: string): AsanaApi {
  const at = encodeURIComponent;
  return {
    me: () => me(token),
    assigned: (ws, since) => list(token, `${API}/tasks?assignee=me&workspace=${ws.gid}&completed_since=${at(since)}&modified_since=${at(since)}&limit=100&opt_fields=${TASK_FIELDS}`),
    followed: async (ws, userGid, since) => {
      try {
        return await list(token, `${API}/workspaces/${ws.gid}/tasks/search?followers.any=${userGid}&modified_at.after=${at(since)}&sort_by=modified_at&limit=100&opt_fields=${TASK_FIELDS}`, 1);
      } catch (e) {
        if (e instanceof ProviderError && [400, 402, 403].includes(e.status)) return [];
        throw e;
      }
    },
    stories: async (gids) => {
      const out = new Map<string, any[]>();
      for (const gid of gids) out.set(gid, await list(token, `${API}/tasks/${gid}/stories?limit=100&opt_fields=${STORY_FIELDS}`));
      return out;
    },
    users: async (workspaces) => {
      const all: any[] = [];
      for (const ws of workspaces) all.push(...(await list(token, `${API}/users?workspace=${ws.gid}&limit=100&opt_fields=name,photo.image_60x60`, 10)));
      return all;
    },
    comment: async (gid, html) => {
      const r = await request('Asana', `${API}/tasks/${gid}/stories?opt_fields=${COMMENT_FIELDS}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: { html_text: html } }),
      });
      return r?.data ?? {};
    },
  };
}

/** `commented`: task gid → when you last commented on it (last ACTIVITY_DAYS only), so sync can watch those comments for likes. */
export interface AsanaMeta { userGid: string; name: string; email?: string; workspaces: Workspace[]; commented?: Record<string, number>; reactionsAt?: number }

async function me(token: string): Promise<AsanaMeta> {
  const { data } = await request('Asana', `${API}/users/me?opt_fields=name,email,workspaces.name`, bearer(token));
  return compact({
    userGid: String(data.gid),
    name: data.name ?? '',
    email: data.email,
    workspaces: (data.workspaces ?? []).map((w: any) => ({ gid: String(w.gid), name: w.name ?? '' })),
  });
}

export async function exchange(code: string, verifier?: string): Promise<Connected> {
  const { clientId, clientSecret } = requireCredentials('asana');
  const t = await request('Asana', 'https://app.asana.com/-/oauth_token', form({
    grant_type: 'authorization_code', client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri('asana'), code, ...(verifier ? { code_verifier: verifier } : {}),
  }));
  const meta = await me(t.access_token);
  return compact({
    accountId: meta.userGid,
    label: meta.workspaces.map((w) => w.name).filter(Boolean).join(', ') || meta.email || meta.name,
    accessToken: t.access_token,
    refreshToken: t.refresh_token,
    expiresAt: expiresAt(t.expires_in),
    meta: { ...meta },
  });
}

/** Revokes the refresh token at Asana, which ends the access tokens it gave. Asana revokes only refresh tokens. */
export async function revoke(t: Tokens): Promise<void> {
  if (!t.refreshToken) return;
  const { clientId, clientSecret } = requireCredentials('asana');
  await request('Asana', 'https://app.asana.com/-/oauth_revoke', form({ client_id: clientId, client_secret: clientSecret, token: t.refreshToken }));
}

export async function refresh(refreshToken: string): Promise<Tokens> {
  const { clientId, clientSecret } = requireCredentials('asana');
  const t = await request('Asana', 'https://app.asana.com/-/oauth_token', form({
    grant_type: 'refresh_token', client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri('asana'), refresh_token: refreshToken,
  }));
  return compact({ accessToken: t.access_token, refreshToken: t.refresh_token ?? refreshToken, expiresAt: expiresAt(t.expires_in) });
}

async function list(token: string, url: string, maxPages = 5): Promise<any[]> {
  const out: any[] = [];
  let next: string | undefined = url;
  for (let i = 0; next && i < maxPages; i++) {
    const r: any = await request('Asana', next, bearer(token));
    out.push(...(r.data ?? []));
    const offset = r.next_page?.offset;
    next = offset ? `${url}&offset=${encodeURIComponent(offset)}` : undefined;
  }
  return out;
}

/**
 * Whether a comment @mentions the user. Asana renders a mention in html_text as a link carrying
 * the user's gid (`data-asana-gid="<gid>"`, or the older `/0/profile/<gid>` and `/0/<gid>/` profile
 * URLs); as a fallback the plain text is checked for "@<full name>".
 */
export function mentions(story: { html_text?: string; text?: string }, userGid: string, name: string): boolean {
  const html = story.html_text ?? '';
  if (html.includes(`data-asana-gid="${userGid}"`) || html.includes(`/0/profile/${userGid}`) || html.includes(`/0/${userGid}/`)) return true;
  return Boolean(name) && (story.text ?? '').toLowerCase().includes(`@${name.toLowerCase()}`);
}

/**
 * A story's readable text from its html_text: @mentions and task links keep their names instead
 * of Asana's profile and task URLs, list items get bullets, and plain links stay as URLs.
 */
export function storyText(story: { html_text?: string; text?: string }): string {
  if (!story.html_text) return (story.text ?? '').trim();
  return story.html_text
    .replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/g, (_, attrs: string, inner: string) => (/data-asana-type=/.test(attrs) ? inner : /href="([^"]+)"/.exec(attrs)?.[1] ?? inner))
    .replace(/<li>/g, '\n• ')
    .replace(/<br\s*\/?>/g, '\n')
    .replace(/<\/?(?:body|strong|em|u|s|code|pre|ul|ol|li|h1|h2|blockquote|hr)[^>]*>/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Asana likes as reactions: a 👍 by each person who liked it, except you. */
export function likes(o: { likes?: { user?: { gid?: string; name?: string; photo?: { image_60x60?: string } } }[] }, userGid: string): ReactionInput['reactions'] {
  const by = (o.likes ?? []).filter((l) => l.user?.gid && l.user.gid !== userGid).map((l) => compact({ name: l.user!.name ?? 'Someone', avatar: l.user!.photo?.image_60x60 }));
  return by.length ? [{ name: '+1', by }] : [];
}

const context = (t: any, ws: Workspace) => t.memberships?.find((m: any) => m.project?.name)?.project.name ?? t.projects?.[0]?.name ?? ws.name;

/**
 * Inbox items for one Asana user:
 * - 'assigned': incomplete tasks assigned to them, modified in the last 14 days.
 * - 'mention': comments from others that @mention them (see `mentions`) on tasks they are
 *   assigned to or follow, from the last 14 days.
 * - 'comment' and 'completed': other comments from others, and others marking the task complete,
 *   on those same tasks in the last 3 days (what Asana's own Slack app DMs about). Followed tasks come from the workspace search
 *   API, which needs a paid plan; free workspaces fall back to assigned tasks only. Only tasks
 *   modified since `since` have their stories read, so steady-state syncs are cheap.
 * - reactions: likes by others on your comments and on tasks you created, from the last 14 days. Task likes
 *   come with the task lists; comment likes with the stories read above, plus a re-read of the tasks you
 *   commented on in the last 3 days (at most MAX_LIKE_TASKS), since a like doesn't mark its task modified.
 *   The first sync that looks for likes (no `reactionsAt` yet) reads every candidate's stories once, so the
 *   likes already there are recorded quietly instead of showing up later as new.
 */
export async function fetchInbox(api: AsanaApi, meta: AsanaMeta | undefined, since: number): Promise<{ items: InboxInput[]; reactions: ReactionInput[]; meta: AsanaMeta }> {
  const user = meta?.workspaces?.length ? meta : await api.me();
  const now = Date.now(), recent = new Date(now - 14 * DAY).toISOString();
  const items: InboxInput[] = [];
  const reactions: ReactionInput[] = [];
  const candidates = new Map<string, { task: any; ws: Workspace }>();
  for (const ws of user.workspaces) {
    for (const t of await api.assigned(ws, recent)) {
      candidates.set(t.gid, { task: t, ws });
      if (t.completed) continue;
      const section = t.memberships?.find((m: any) => m.section?.name)?.section.name;
      items.push(compact({
        externalId: `task:${t.gid}`,
        kind: 'assigned' as const,
        title: t.name || 'Untitled task',
        body: (t.notes ?? '').trim().slice(0, 4000),
        due: t.due_at ?? t.due_on ?? undefined,
        section: section && !/^untitled section$/i.test(section) ? section : undefined,
        author: t.created_by?.name ?? 'Asana',
        authorAvatar: t.created_by?.photo?.image_60x60,
        context: context(t, ws),
        url: t.permalink_url ?? `https://app.asana.com/0/0/${t.gid}`,
        createdAt: Date.parse(t.modified_at) || now,
      }));
    }
    for (const t of await api.followed(ws, user.userGid, recent)) if (!candidates.has(t.gid)) candidates.set(t.gid, { task: t, ws });
  }
  for (const { task, ws } of candidates.values()) {
    const at = Date.parse(task.created_at);
    const liked = likes(task, user.userGid);
    if (task.created_by?.gid !== user.userGid || !(at >= now - 14 * DAY) || !liked.length) continue;
    reactions.push({ externalId: `reaction:task:${task.gid}`, title: task.name || 'Untitled task', body: '', context: context(task, ws), url: task.permalink_url ?? `https://app.asana.com/0/0/${task.gid}`, postedAt: at, reactions: liked });
  }
  const storiesSince = user.reactionsAt ? since : 0;
  const changed = [...candidates.values()]
    .filter(({ task }) => (Date.parse(task.modified_at) || now) >= storiesSince)
    .sort((a, b) => Date.parse(b.task.modified_at) - Date.parse(a.task.modified_at))
    .slice(0, MAX_STORY_TASKS);
  const commented: Record<string, number> = Object.fromEntries(Object.entries(user.commented ?? {}).filter(([gid, at]) => at >= now - ACTIVITY_DAYS * DAY && candidates.has(gid)));
  const recheck = Object.entries(commented)
    .filter(([gid]) => !changed.some(({ task }) => task.gid === gid))
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_LIKE_TASKS)
    .map(([gid]) => candidates.get(gid)!);
  const read = [...changed, ...recheck];
  const feeds = read.length ? await api.stories(read.map(({ task }) => String(task.gid))) : new Map<string, any[]>();
  for (const { task, ws } of read) {
    const stories = feeds.get(String(task.gid)) ?? [];
    delete commented[task.gid];
    const assignedItem = items.find((i) => i.externalId === `task:${task.gid}`);
    if (assignedItem) {
      const comments = stories.filter((s) => s.resource_subtype === 'comment_added' && s.text).slice(-5);
      if (comments.length) assignedItem.comments = comments.map((s) => compact({ gid: String(s.gid), author: s.created_by?.name ?? 'Asana', authorAvatar: s.created_by?.photo?.image_60x60, text: storyText(s).slice(0, 1000), createdAt: Date.parse(s.created_at) || now, mine: s.created_by?.gid === user.userGid || undefined, edited: s.is_edited || undefined }));
    }
    for (const s of stories) {
      const at = Date.parse(s.created_at);
      if (s.created_by?.gid === user.userGid && s.resource_subtype === 'comment_added' && at >= now - 14 * DAY) {
        if (at >= now - ACTIVITY_DAYS * DAY) commented[task.gid] = Math.max(commented[task.gid] ?? 0, at);
        const liked = likes(s, user.userGid);
        if (liked.length) reactions.push({ externalId: `reaction:story:${s.gid}`, title: task.name || 'Untitled task', body: storyText(s).slice(0, 1000), context: context(task, ws), url: task.permalink_url ?? `https://app.asana.com/0/0/${task.gid}`, postedAt: at, reactions: liked });
      }
      if (s.created_by?.gid === user.userGid || !(at >= now - 14 * DAY)) continue;
      const mention = s.resource_subtype === 'comment_added' && mentions(s, user.userGid, user.name);
      const kind = mention ? 'mention' : at < now - ACTIVITY_DAYS * DAY ? null : s.resource_subtype === 'comment_added' ? 'comment' : s.resource_subtype === 'marked_complete' ? 'completed' : null;
      if (!kind) continue;
      items.push(compact({
        externalId: `story:${s.gid}`,
        kind,
        title: task.name || 'Untitled task',
        body: kind === 'completed' ? '' : storyText(s).slice(0, 1000),
        author: s.created_by?.name ?? 'Asana',
        authorAvatar: s.created_by?.photo?.image_60x60,
        context: context(task, ws),
        url: task.permalink_url ?? `https://app.asana.com/0/0/${task.gid}`,
        createdAt: at,
      }));
    }
  }
  return { items, reactions, meta: { ...user, commented } };
}
