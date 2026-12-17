// A notification when each session starts, with Open and Snooze 10 min. Timers are rebuilt
// whenever the data changes, and every half hour so tomorrow's sessions come into range.
import { Notification } from 'electron';
import { t } from '../shared/i18n';
import { settings } from './config';
import { noticeHandled } from '../shared/attention';
import { signInNoticeText, type SignInNotice } from '../shared/claim';
import { inboxNotices, plainNotices } from '../shared/inboxNotice';
import { plainWaiting, type PlainPanelChat } from '../shared/agentsPanel';
import { notifiesAbout } from '../shared/notifySources';
import type { InboxItem } from '../shared/integrations';
import { sessionNotice } from '../shared/menubar';
import type { Model } from '../shared/model';
import { fromKey, whenAt } from '../shared/time';

const timers: NodeJS.Timeout[] = [];
const fired = new Set<string>();
const live = new Set<Notification>();
const HORIZON = 36 * 3600e3;

/** Settings → Pause notifications: nothing shows until then, and what arrived meanwhile stays quiet. */
const paused = () => settings().pausedUntil > Date.now();

const keyOf = (s: { _id: string; day: string; start: number }) => `${s._id}:${s.day}:${s.start}`;
const startsAt = (s: { day: string; start: number }) => {
  const d = fromKey(s.day);
  d.setMinutes(s.start);
  return d.getTime();
};

export function scheduleNotifications(m: Model | null, enabled: boolean, open: (sessionId: string) => void): void {
  for (const t of timers) clearTimeout(t);
  timers.length = 0;
  if (!m || !enabled || !Notification.isSupported()) return;
  const now = Date.now();
  for (const s of m.sessions) {
    const delay = startsAt(s) - now, key = keyOf(s);
    if (fired.has(key) || delay < -60e3 || delay > HORIZON) continue;
    timers.push(setTimeout(() => show(m, s._id, key, open), Math.max(0, delay)));
  }
}

function show(m: Model, id: string, key: string, open: (sessionId: string) => void, snoozed = false): void {
  const s = m.session(id);
  if (!s || (!snoozed && keyOf(s) !== key)) return;
  fired.add(key);
  if (paused()) return;
  const { title, body } = sessionNotice(m, s);
  const n = new Notification({
    title,
    body,
    // Stays on screen until answered, like the Mac's alert style (electron-builder.cjs), on Windows and Linux too.
    timeoutType: 'never',
    actions: [
      { type: 'button', text: t('shell.keys.open') },
      { type: 'button', text: t('shell.session.snooze') },
    ],
  });
  live.add(n);
  const done = () => live.delete(n);
  n.on('click', () => {
    done();
    open(id);
  });
  n.on('action', (_e, index) => {
    done();
    if (index === 0) open(id);
    else setTimeout(() => show(m, id, key, open, true), 10 * 60e3);
  });
  n.on('close', done);
  n.show();
}

let seenInbox: Set<string> | null = null;
/** Inbox notifications on screen or in Notification Center, and the items each stands for. */
const notices = new Map<Notification, string[]>();

/** Takes down the Inbox notifications whose items have all been read or archived, on this Mac or elsewhere. */
export function dismissHandled(handled: ReadonlySet<string>): void {
  for (const [n, ids] of notices) {
    if (!noticeHandled(ids, handled)) continue;
    notices.delete(n);
    live.delete(n);
    n.close();
  }
}

/**
 * A notification for each Inbox item that arrives while Kepler runs. The first list after
 * connecting only records what's there, and items older than ten minutes (a reconnect's
 * backfill) stay quiet. More than three at once become one summary.
 */
/** An item's latest arrival: a DM conversation comes back with a new createdAt for each message. */
const arrival = (i: InboxItem) => `${i._id}:${i.createdAt}`;

/** `open` gets the notice clicked; an agent one names its chat, which opens in Agents. Sources in `off` stay quiet. */
export function notifyInbox(items: InboxItem[] | null, enabled: boolean, open: (note: { id: string; chat?: string }) => void, off: ReadonlySet<string> = new Set()): void {
  if (!items) {
    seenInbox = null;
    return;
  }
  if (!seenInbox) {
    seenInbox = new Set(items.map(arrival));
    return;
  }
  const fresh = items.filter((i) => !seenInbox!.has(arrival(i)) && !i.read && i.createdAt > Date.now() - 10 * 60e3 && notifiesAbout(off, i.provider));
  for (const i of items) seenInbox.add(arrival(i));
  if (!enabled || !fresh.length || paused() || !Notification.isSupported()) return;
  const notes = inboxNotices(fresh);
  for (const { id, ids, title, body, chat } of notes) {
    const n = new Notification({ title, body: body.replace(/\s+/g, ' ').slice(0, 220), silent: false });
    const done = () => (live.delete(n), notices.delete(n));
    live.add(n);
    notices.set(n, ids ?? [id]);
    n.on('click', () => {
      done();
      open(chat ? { id, chat } : { id });
    });
    n.on('close', done);
    n.show();
  }
}

/** Each plain chat's newest repliedAt as last listed (null until the first list after connecting), and the chats themselves. */
let seenPlain: Map<string, number> | null = null;
const plainNow = new Map<string, PlainPanelChat>();
/** How long a finished reply waits before it notifies: a chat you're watching is marked read by then and stays quiet. */
const PLAIN_SETTLE_MS = 1500;

/**
 * A notification for each plain chat whose reply finishes or fails while Kepler runs and you haven't opened it, like an
 * agent chat's (src/shared/inboxNotice.ts plainNotices). The first list after connecting only records what's there,
 * and a reply older than ten minutes stays quiet. It comes down once you open the chat (dismissHandled).
 */
export function notifyPlain(chats: PlainPanelChat[] | null, enabled: boolean, open: (chat: string) => void, off: ReadonlySet<string> = new Set()): void {
  if (!chats) {
    seenPlain = null;
    plainNow.clear();
    return;
  }
  const was = seenPlain;
  seenPlain = new Map(chats.map((c) => [c._id, c.repliedAt ?? 0]));
  plainNow.clear();
  for (const c of chats) plainNow.set(c._id, c);
  if (!was) return;
  const fresh = chats.filter((c) => c.repliedAt && c.repliedAt > (was.get(c._id) ?? 0) && c.repliedAt > Date.now() - 10 * 60e3);
  if (!enabled || !fresh.length || !notifiesAbout(off, 'chats') || !Notification.isSupported()) return;
  setTimeout(() => {
    const still = fresh.flatMap((c) => {
      const now = plainNow.get(c._id);
      return now && now.repliedAt === c.repliedAt && plainWaiting(now) ? [now] : [];
    });
    if (paused()) return;
    for (const { id, title, body, chat } of plainNotices(still)) {
      const n = new Notification({ title, body: body.replace(/\s+/g, ' ').slice(0, 220), silent: false });
      const done = () => (live.delete(n), notices.delete(n));
      live.add(n);
      notices.set(n, [id]);
      n.on('click', () => {
        done();
        open(chat);
      });
      n.on('close', done);
      n.show();
    }
  }, PLAIN_SETTLE_MS);
}

const seenSignIns = new Set<string>();

/**
 * A notification for each sign-in on another device (account:signIns) less than ten minutes old, once per launch; an
 * older one (a Mac that slept through it) shows only in the window's card. `open` gets the one clicked.
 */
export function notifySignIns(list: SignInNotice[], open: (notice: SignInNotice) => void): void {
  const fresh = list.filter((s) => !seenSignIns.has(s.id) && s.at > Date.now() - 10 * 60e3);
  for (const s of list) seenSignIns.add(s.id);
  if (!fresh.length || paused() || !Notification.isSupported()) return;
  for (const s of fresh) {
    const n = new Notification(signInNoticeText(s, whenAt(s.at)));
    live.add(n);
    n.on('click', () => {
      live.delete(n);
      open(s);
    });
    n.on('close', () => live.delete(n));
    n.show();
  }
}
