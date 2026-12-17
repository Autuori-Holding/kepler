// Your own message, drawn the moment you send it: in its final place and style, with a quiet line under it while it
// goes out, and Retry under it if it fails. Every composer (Slack, agent chats, Captains, Kepler Agent) uses these.
import { slackTs, type InboxItem, type Provider, type SlackSelf, type ThreadMessage } from './integrations';
import { CANVAS } from './canvasAgent';
import { t } from './i18n';

/**
 * sending: on its way. waiting: kept on this device until the connection is back, then it goes by itself. sent: the
 * far side took it and the conversation hasn't shown its copy yet. queued: the far side has it waiting behind work in
 * progress (an agent turn). failed: it didn't go.
 */
export type SendState = 'sending' | 'waiting' | 'sent' | 'queued' | 'failed';

/** What a drawn message offers while it isn't settled: Retry sends it again, Edit puts it back in the box, Remove drops it. */
export interface SendStatus { state: SendState; error?: string; retry?: () => void; edit?: () => void; remove?: () => void }

/** A message of yours the conversation doesn't show yet, as a thread draws it. */
export type OutgoingMessage = ThreadMessage & { send: SendStatus };

/** The "Sending…" line waits this long, so a send that lands quickly never flashes it. */
export const SENDING_LINE_DELAY_MS = 600;

/** How long a sent message stays drawn while the conversation catches up; after that the server copy is trusted to be there. */
export const LANDING_WAIT_MS = 20_000;

/** The line under a message kept on this device while the connection is down; it goes once it's back, so it never asks for Retry. */
export const waitingLine = (): string => t('agents.status.waitingConnection');

/** The line under a message that isn't settled, or null when it needs none (sent, or still inside the delay). */
export function sendLine(status: Pick<SendStatus, 'state' | 'error'>, shownFor: number): string | null {
  if (status.state === 'failed') return status.error ? t('agents.status.notSentError', { error: status.error }) : t('agents.status.notSent');
  if (status.state === 'sending' && shownFor >= SENDING_LINE_DELAY_MS) return t('agents.canvas.sending');
  if (status.state === 'waiting') return waitingLine();
  if (status.state === 'queued') return t('agents.status.queued');
  return null;
}

/** A photo or video you attached, kept on the drawn message so it shows (and opens) before the upload is anywhere. */
/** A file you attached, as this device keeps it: a photo or video by its local URL, or any other file (`file`) by its local URL with its type, size and, for a PDF, its first page. */
export interface LocalMedia { name: string; url: string; video: boolean; width?: number; height?: number; file?: { type: string; bytes: number; page?: string } }

/** An agent reply is kept with a "📎 2 attachments" line under its text; this is the text you typed. */
export const withoutFilesLine = (text: string): string => text.replace(/\n\n📎 \d+ attachments?$/, '');

/**
 * What you attached to messages sent from this device this session, by conversation and text, so a sent message
 * keeps its thumbnails (and opens them) after the server copy, which has only a "📎" line, replaces the drawn one.
 */
const sentMedia = new Map<string, { text: string; media: LocalMedia[] }[]>();
export function rememberMedia(conversation: string, text: string, media: readonly LocalMedia[]): void {
  if (!media.length) return;
  sentMedia.set(conversation, [...(sentMedia.get(conversation) ?? []).slice(-19), { text: withoutFilesLine(text).trim(), media: [...media] }]);
}
export const mediaFor = (conversation: string, text: string): LocalMedia[] | undefined =>
  sentMedia.get(conversation)?.findLast((s) => s.text === withoutFilesLine(text).trim())?.media;

/**
 * Whether a reply box draws your reply in the conversation the moment you send it, and empties the box: Agent chats,
 * and Slack whether or not the thread has loaded yet, so a send never waits for the thread's first read.
 */
export const drawsReply = (provider: Provider): boolean => provider === CANVAS || provider === 'slack';

/**
 * The message a Slack item is about, as a thread of one: it stands in for a thread that hasn't loaded yet, so a reply
 * that posts first goes in beside the message it answers. The first read replaces it (keepPosted keeps the reply).
 */
export const itemMessage = (item: Pick<InboxItem, 'externalId' | 'author' | 'authorAvatar' | 'body'>): ThreadMessage => ({ ts: slackTs(item), author: item.author, ...(item.authorAvatar ? { authorAvatar: item.authorAvatar } : {}), text: item.body, files: 0 });

/**
 * Who a Slack reply of yours is drawn as: you on its connection (`self`, the name and picture the posted copy carries),
 * else your newest message in the thread. Never "You" with initials while the connection knows you, so the drawn row
 * and the server's copy show the same face.
 */
export function replyAuthor(thread: readonly ThreadMessage[] | null | undefined, self: SlackSelf | undefined): Pick<ThreadMessage, 'author' | 'authorAvatar'> {
  const mine = thread?.findLast((m) => m.mine), avatar = self?.avatar ?? mine?.authorAvatar;
  return { author: self?.name ?? mine?.author ?? 'You', ...(avatar ? { authorAvatar: avatar } : {}) };
}

/**
 * The ts of your reply in a thread a send read back (`after`): the newest message of yours that the thread shown before
 * (`before`) didn't have. Its row takes the drawn copy's key, so it settles in place instead of being drawn again.
 */
export const landedTs = (before: readonly ThreadMessage[] | null | undefined, after: readonly ThreadMessage[]): string | undefined =>
  after.findLast((m) => m.mine && !before?.some((b) => b.ts === m.ts))?.ts;

/**
 * The Slack thread with the reply that just posted, in place of the drawn copy: a quick reply answers with only
 * the posted message, so it goes in at its ts beside what the thread already had. The drawn copy's name and
 * avatar carry over when Slack's answer lacks them, so the row doesn't change as it settles.
 */
export function withPosted(thread: readonly ThreadMessage[], posted: ThreadMessage, drawn?: Pick<ThreadMessage, 'author' | 'authorAvatar'>): ThreadMessage[] {
  const settled: ThreadMessage = { ...posted, authorAvatar: posted.authorAvatar ?? drawn?.authorAvatar, author: posted.author === 'You' && drawn?.author ? drawn.author : posted.author };
  return [...thread.filter((m) => m.ts !== posted.ts), settled].sort((a, b) => Number(a.ts) - Number(b.ts));
}

/**
 * A fresh read of a Slack thread, keeping messages of yours posted since `since` (ms) that the read doesn't have:
 * Slack can answer a read from just before your post, and the reply mustn't vanish and come back.
 */
export function keepPosted(fresh: readonly ThreadMessage[], current: readonly ThreadMessage[] | null, since: number): ThreadMessage[] {
  const missing = (current ?? []).filter((m) => m.mine && Number(m.ts) * 1000 >= since && !fresh.some((f) => f.ts === m.ts));
  return missing.length ? [...fresh, ...missing].sort((a, b) => Number(a.ts) - Number(b.ts)) : [...fresh];
}
