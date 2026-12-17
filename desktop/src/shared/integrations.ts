// Google Calendar, Asana and Slack for desktop and mobile: a Convex subscription of its own, the inbox,
// external calendar events, pending Google edits, and the small pure helpers the views share.
// Each app supplies the deployment URL and a way to open the provider's authorize page.
import { perAccount } from './accountCaches';
import type { OptimisticLocalStore } from 'convex/browser';
import { makeFunctionReference, type FunctionReference } from 'convex/server';
import { ConvexError } from 'convex/values';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { agentLists, countsUnread, inboxUnread, inInbox, setAgentHome, type Chat, type ChatRef } from './agents';
import type { Attention } from './attention';
import { holdClient, lastResult } from './convexClient';
import { captainPollMs, captainsRefreshDue, CAPTAINS_REFRESH, type Captain, type CaptainFile, type CaptainUploadArgs, type CaptainEarlier, type CaptainMessage, type CaptainUploadTarget, type CaptainView, keepEarlier, newerView, type PendingCaptainSend, sendLanded } from './captains';
import { FLIGHT_REFRESH, flightMessage, nextLeave, TASKS_UNREAD, withLeaving, type CrewIssue, type FlightGroup, type FlightHide, type FlightIssue, type FlightRow, type FlightSeek, type FlightThread, type IssueMeta, type Leaving } from './inFlight';
import type { DraftEdit, DraftRow, DraftSync } from './draftSync';
import type { ItemReaction } from './inboxReactions';
import type { AgentConnection } from './agentAdapter';
import type { CapyServer } from './capyServer';
import { setCapyWeb } from './config';
import type { StartArgs, StartResult, UploadArgs, UploadResult } from './newChat';
import { byStartThenLongest } from './layout';
import type { CapyModelList, ModelChoice, ModelDefaults } from './capyModels';
import { holdQuickReconnect } from './reconnect';
import { DEVICE_LANGUAGE_PREF, lang, t, type Lang, type LanguagePref } from './i18n';
import { addDays, dkey, formatDate, fromKey, hourOpt, monthDay, monthDayYear, blockTime, todayKey, weekdayMonthDay } from './time';
import type { CapyChat } from './agentsPanel';
import type { Upload } from './uploads';
import { useAppVisible } from './visibility';
import { currentLinkWindow, useLinkWindow } from './linkWindow';
import { refusesWindow } from './fileLinks';
import { deviceZone, ZONE_PREFS } from './timeZone';
import { CANVAS, CANVAS_NAME } from './canvasAgent';
import type { ChannelList } from './channelTags';

export type Provider = 'google' | 'asana' | 'slack' | typeof CANVAS;
export interface ProviderInfo { provider: Provider; configured: boolean }
/** `web` is where the agent connection opens on the web, as its deployment serves it. */
export interface Connection { _id: string; provider: Provider; label: string; status: 'active' | 'error'; error?: string; signedOut?: boolean; errorAt?: number; color?: string; lastSyncAt?: number; canEdit?: boolean; me?: SlackSelf; web?: string }
/** You on a Slack connection: the name and picture your own messages carry, so a reply is drawn with them from the start. */
export interface SlackSelf { name: string; avatar?: string }

/** Your pictures on every Slack connection, for the apps to load at startup so a reply's avatar is there on its first frame. */
export const selfAvatars = (connections: readonly Pick<Connection, 'me'>[]): string[] => [...new Set(connections.flatMap((c) => (c.me?.avatar ? [c.me.avatar] : [])))];

export interface Calendar { _id: string; connectionId: string; calendarId: string; name: string; color: string; enabled: boolean; primary: boolean; writable?: boolean; sessions?: boolean }
export interface IntegrationsList { providers: ProviderInfo[]; connections: Connection[]; calendars: Calendar[] }
export interface ExternalEvent { _id: string; title: string; start: number; end: number; allDay: boolean; day: string; endDay: string; location?: string; url?: string; meetUrl?: string; status?: string; color: string; account: string; calendarName: string; calendar?: string; editable?: boolean }
/** events:details: what the calendar's hover card shows beyond the block (convex/providers/google.ts toDetails). */
export interface EventGuest { name?: string; email?: string; rsvp: 'yes' | 'no' | 'maybe' | 'waiting'; organizer?: boolean; self?: boolean; optional?: boolean }
export interface EventDetails { description?: string; organizer?: { name?: string; email?: string }; guests?: EventGuest[]; guestCount?: number; timeZone?: string }
export type EventPatch = { title?: string; start?: number; end?: number; day?: string };
export type NewEvent = { calendar: string; title: string; start: number; end: number; allDay?: boolean };
export interface InboxItem { _id: string; provider: Provider; connectionId: string; externalId: string; kind: 'mention' | 'thread' | 'assigned' | 'comment' | 'completed' | 'dm' | 'reaction' | 'working' | 'ready' | 'question' | 'failed'; title: string; body: string; author: string; authorAvatar?: string; context: string; url: string; createdAt: number; read: boolean; archived: boolean; taskId?: string; images?: { url: string; width?: number; height?: number }[]; due?: string; section?: string; comments?: InboxComment[]; reactions?: ItemReaction[]; threadSeen?: string; latest?: { ts: string; author: string; authorAvatar?: string; text: string }; [CANVAS]?: CanvasInfo; pinnedAt?: number; keptAt?: number; snoozedUntil?: number; archivedAt?: number }
/** An agent turn: its outputs are fetched as short-lived signed URLs; `question` is what the agent asked, answered once. */
export interface CanvasInfo { eventId: string; canvasId: string; chatId: string; turnId: string; outputs: CanvasOutput[]; attachments?: CanvasAttachment[]; question?: { itemId: string; questions: CanvasAsk[] }; answeredAt?: number; startedAt?: number; answers?: Record<string, string[]>; endedAt?: number; endReason?: string; liveAt?: number; start?: { requestId: string; reconciledAt?: number } }
export interface CanvasOutput { fileId: string; kind: 'image' | 'video' | 'audio'; name: string; bytes?: number; width?: number; height?: number; durationSeconds?: number }
/** A file you sent that started an agent turn; it's signed through canvasMedia like an output. */
export interface CanvasAttachment { eventId: string; fileId: string; kind: 'image' | 'video' | 'audio'; name: string; mimeType?: string }
export interface CanvasAsk { id: string; header?: string; question: string; options?: { label: string; description?: string }[]; isSecret?: boolean; isOther?: boolean }
export interface CanvasMedia { url: string; expiresAt: number; posterUrl?: string }

/**
 * When an agent output whose signed URL was refused is asked for again, or null to give up and show "Preview
 * unavailable · Retry". A pending copy (review_copy_pending: the agent’s server is making it) is asked for again after 1 second,
 * every 2 seconds for its first 30 seconds, every 5 to two minutes, every 15 to six minutes, then every minute for
 * MEDIA_PENDING_FOR (pendingDelay); any other refusal (chat_media_url can start your agent session
 * to make a copy) after 2, 4, 8 and then every 16 minutes for MEDIA_REFUSED_FOR. Outputs older than
 * 30 days aren't retried. Retries run only while the output is on screen and the app is visible.
 */
export const MEDIA_PENDING_FOR = 20 * 60_000;
export const MEDIA_REFUSED_FOR = 30 * 60_000;
const MEDIA_RECENT = 30 * 86_400_000;
export interface MediaRefusal { first: number; at: number; tries: number; pending: boolean }
const pendingDelay = (tries: number, waited: number): number => (tries <= 1 ? 1000 : waited < 30_000 ? 2000 : waited < 120_000 ? 5000 : waited < 360_000 ? 15_000 : 60_000);
export const mediaRetryAt = (r: MediaRefusal, createdAt: number): number | null => {
  if (r.at - createdAt >= MEDIA_RECENT) return null;
  const next = r.at + (r.pending ? pendingDelay(r.tries, r.at - r.first) : Math.min(16, 2 ** r.tries) * 60_000);
  return next - r.first <= (r.pending ? MEDIA_PENDING_FOR : MEDIA_REFUSED_FOR) ? next : null;
};

/** What the agent's server answers while it makes the review copy: review_copy_pending, or on prod today not_found with "is being prepared". */
export const pendingCopy = (e: unknown): boolean => integrationCode(e) === 'review_copy_pending' || /review copy is being prepared/i.test(integrationError(e));

/** One output's preview: undefined while it loads, 'preparing' while the agent makes it or a retry is due, 'unavailable' once retries gave up. */
export type CanvasPreview = CanvasMedia | 'preparing' | 'unavailable' | undefined;
export const previewReady = (m: CanvasPreview): CanvasMedia | undefined => (typeof m === 'object' ? m : undefined);

/**
 * Each output's signed URL, asked for again on its own timer (mediaRetryAt) until the agent serves it, so a preview
 * fills in place without reopening the chat. `retry` starts a given-up output over.
 */
export function useCanvasMedia(item: Pick<InboxItem, '_id' | 'createdAt'>, fileIds: readonly string[], get: (id: string, fileId: string) => Promise<CanvasMedia>): { media: CanvasPreview[]; retry: (fileId: string) => void } {
  const [got, setGot] = useState<Record<string, CanvasMedia | MediaRefusal>>({});
  const [tick, setTick] = useState(0);
  const asking = useRef(new Set<string>());
  const mounted = useRef(true);
  const visible = useAppVisible();
  const files = fileIds.join('\n'), itemId = item._id, createdAt = item.createdAt;
  useEffect(() => {
    mounted.current = true;
    return () => void (mounted.current = false);
  }, []);
  useEffect(() => {
    const now = Date.now();
    let wake = Infinity;
    for (const f of files.split('\n')) {
      const s = got[f];
      if (asking.current.has(f) || (s && 'url' in s)) continue;
      const due = s ? mediaRetryAt(s, createdAt) : now;
      if (due === null) continue;
      if (s && (due > now || !visible)) {
        wake = Math.min(wake, due);
        continue;
      }
      asking.current.add(f);
      get(itemId, f).then(
        (m) => {
          asking.current.delete(f);
          if (mounted.current) setGot((cur) => ({ ...cur, [f]: m }));
        },
        (e: unknown) => {
          asking.current.delete(f);
          if (!mounted.current) return;
          const at = Date.now(), pending = pendingCopy(e);
          setGot((cur) => {
            const p = cur[f], prev = p && !('url' in p) ? p : undefined;
            return { ...cur, [f]: { first: prev?.first ?? at, at, tries: (prev?.tries ?? 0) + 1, pending } };
          });
        },
      );
    }
    if (!visible || wake === Infinity) return;
    const timer = setTimeout(() => setTick((n) => n + 1), Math.max(0, wake - now));
    return () => clearTimeout(timer);
  }, [itemId, files, got, tick, visible]);
  const retry = useCallback((f: string) => setGot((cur) => Object.fromEntries(Object.entries(cur).filter(([k]) => k !== f))), []);
  const media = fileIds.map((f): CanvasPreview => {
    const s = got[f];
    return !s ? undefined : 'url' in s ? s : mediaRetryAt(s, createdAt) === null ? 'unavailable' : 'preparing';
  });
  return { media, retry };
}
/** Waveforms per audio file, kept for the session; the server keeps them for good. */
const peaksCache = perAccount(new Map<string, Promise<number[] | null>>());

/** An audio output's waveform once its file is ready: undefined while it's worked out, null when there's none to draw. */
export function useCanvasPeaks(get: ((id: string, fileId: string) => Promise<number[] | null>) | undefined, itemId: string, fileId: string, ready: boolean): number[] | null | undefined {
  const [peaks, setPeaks] = useState<number[] | null | undefined>(undefined);
  useEffect(() => {
    if (!ready || !get) return;
    let live = true, p = peaksCache.get(fileId);
    if (!p) {
      p = get(itemId, fileId);
      peaksCache.set(fileId, p);
      p.catch(() => peaksCache.delete(fileId));
    }
    p.then((x) => live && setPeaks(x), () => live && setPeaks(null));
    return () => void (live = false);
  }, [itemId, fileId, ready]);
  return peaks;
}
export interface Mention { id: string; name: string }
export interface Person { id: string; name: string; avatar?: string }

/**
 * Who an @ can name in a reply: the conversation's own people first, newest first, then the rest of the
 * workspace. The conversation's people include guests from outside the workspace (a shared channel's),
 * whom the workspace's member list never has.
 */
/** People matching a search, best first: names that start with it, then names with a word that does, then names containing it. */
export function findPeople<T extends { name: string }>(people: readonly T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...people];
  const tier = (name: string) => {
    const n = name.toLowerCase();
    return n.startsWith(q) ? 0 : n.split(/[\s._-]+/).some((w) => w.startsWith(q)) ? 1 : n.includes(q) ? 2 : 3;
  };
  return people.map((p) => ({ p, t: tier(p.name) })).filter((x) => x.t < 3).sort((a, b) => a.t - b.t).map((x) => x.p);
}

export function mentionable(thread: readonly ThreadMessage[] | null, people: readonly Person[]): Person[] {
  const seen = new Set<string>();
  const here: Person[] = [];
  for (const m of [...(thread ?? [])].reverse()) {
    if (!m.user || m.mine || seen.has(m.user)) continue;
    seen.add(m.user);
    here.push({ id: m.user, name: m.author, ...(m.authorAvatar ? { avatar: m.authorAvatar } : {}) });
  }
  return [...here, ...people.filter((p) => !seen.has(p.id))];
}
/** `edited`: changed after posting (shown as "(edited)"); `editable`: yours, and the Slack token may edit and delete it. */
export interface ThreadMessage { ts: string; author: string; authorAvatar?: string; text: string; md?: boolean; files: number; mine?: boolean; user?: string; url?: string; attachments?: Attachment[]; reactions?: Reaction[]; edited?: boolean; editable?: boolean }
/**
 * A file on a Slack message: images load through Kepler's signed `thumb`/`full` URLs; other files open in Slack (`url`).
 * `stream` is a video's signed Kepler URL for its Slack file, which plays with no Slack token.
 */
export interface Attachment { id: string; name: string; kind: 'image' | 'video' | 'file'; thumb?: string; full?: string; width?: number; height?: number; size?: number; url?: string; stream?: string }
/** A reaction on a Slack message; `image` is set for custom workspace emoji, `users` are who reacted (Slack ids). */
export interface Reaction { name: string; count: number; mine?: boolean; image?: string; users?: string[]; names?: string[] }
/** An Asana comment carries its story `gid`, and `mine` when you wrote it. */
/** The agent comments also carry the send's requestId, `queued` while the agent holds it behind a running turn, the turn it then started, and its files. */
export interface InboxComment { gid?: string; author: string; authorAvatar?: string; text: string; createdAt: number; mine?: boolean; edited?: boolean; requestId?: string; queued?: boolean; ranTurn?: string; files?: CanvasAttachment[] }

/** A file going with an agent reply in the outbox: its agent upload id, and its name, type and size for Edit. */
export interface CanvasSendFile { uploadId: string; name?: string; type?: string; bytes?: number }
/**
 * An agent reply in the outbox (inbox:canvasOutbox): saved on the server before it's sent, so it survives the app closing
 * and shows on both devices, Sending… while the server tries it (again, while the workspace wakes) and Not sent once it
 * gives up. It leaves the outbox when it lands, and the chat shows it as yours.
 */
export interface CanvasSend { _id: string; itemId: string; canvasId: string; chatId: string; requestId: string; text: string; files?: CanvasSendFile[]; state: 'sending' | 'failed'; error?: string; code?: string; createdAt: number }

type NoArgs = Record<string, never>;
/** The link window (@shared/fileLinks) sent with every read that returns signed file links, so they're re-signed each window. */
type LinkWindow = { window?: number };
/** attention:counts: every counter and badge, and the notified items you've since handled. */
export type Counts = Attention & { handled: string[] };
const refs = {
  list: makeFunctionReference<'query', NoArgs, IntegrationsList>('integrations:list'),
  range: makeFunctionReference<'query', { from: string; to: string }, ExternalEvent[]>('events:range'),
  eventDetails: makeFunctionReference<'query', { id: string }, EventDetails | null>('events:details'),
  inbox: makeFunctionReference<'query', LinkWindow, InboxItem[]>('inbox:list'),
  unread: makeFunctionReference<'query', NoArgs, number>('inbox:unreadCount'),
  agents: makeFunctionReference<'query', NoArgs, InboxItem[]>('agents:list'),
  agentConnections: makeFunctionReference<'query', NoArgs, AgentConnection[]>('agents:connections'),
  reviewChat: makeFunctionReference<'mutation', ChatRef & { read: boolean }, null>('agents:review'),
  archiveChat: makeFunctionReference<'mutation', ChatRef & { archived: boolean }, null>('agents:archive'),
  pinChat: makeFunctionReference<'mutation', ChatRef & { pinned: boolean }, null>('agents:pin'),
  linkChat: makeFunctionReference<'mutation', ChatRef & { taskId: string | null }, null>('agents:setTask'),
  startConnect: makeFunctionReference<'mutation', { provider: Provider }, { url: string }>('integrations:startConnect'),
  connectCapy: makeFunctionReference<'action', { apiKey: string; server?: CapyServer }, null>('agents:connectCapy'),
  disconnectCapy: makeFunctionReference<'mutation', NoArgs, null>('agents:disconnectCapy'),
  disconnect: makeFunctionReference<'mutation', { id: string }, unknown>('integrations:disconnect'),
  setCalendar: makeFunctionReference<'mutation', { id: string; enabled?: boolean; color?: string }, unknown>('integrations:setCalendar'),
  setSessionCalendar: makeFunctionReference<'mutation', { id: string | null }, unknown>('mirror:setCalendar'),
  syncNow: makeFunctionReference<'mutation', { id?: string; manual?: boolean }, unknown>('integrations:syncNow'),
  setRead: makeFunctionReference<'mutation', { ids: string[]; read: boolean }, unknown>('inbox:setRead'),
  archive: makeFunctionReference<'mutation', { ids: string[]; archived: boolean }, unknown>('inbox:archive'),
  snooze: makeFunctionReference<'mutation', { ids: string[]; until: number | null }, unknown>('inbox:snooze'),
  archivedInbox: makeFunctionReference<'query', LinkWindow, InboxItem[]>('inbox:archived'),
  pin: makeFunctionReference<'mutation', { ids: string[]; pinned: boolean }, unknown>('inbox:pin'),
  toTask: makeFunctionReference<'mutation', { id: string }, { taskId: string }>('inbox:toTask'),
  reply: makeFunctionReference<'action', { id: string; text: string; mentions?: Mention[]; files?: { storageId: string; name: string }[]; requestId?: string; attachments?: { uploadId: string }[]; quick?: boolean } & LinkWindow, ThreadMessage[] | null>('inbox:reply'),
  uploadUrl: makeFunctionReference<'mutation', NoArgs, string>('inbox:uploadUrl'),
  plainUpload: makeFunctionReference<'mutation', NoArgs, string>('plainChats:uploadUrl'),
  seeThread: makeFunctionReference<'mutation', { id: string; ts: string }, unknown>('inbox:seeThread'),
  react: makeFunctionReference<'action', { id: string; ts: string; name: string; on: boolean } & LinkWindow, ThreadMessage[]>('inbox:react'),
  editMessage: makeFunctionReference<'action', { id: string; message: string; text: string; mentions?: Mention[] } & LinkWindow, ThreadMessage[] | null>('inbox:editMessage'),
  deleteMessage: makeFunctionReference<'action', { id: string; message: string } & LinkWindow, ThreadMessage[] | null>('inbox:deleteMessage'),
  emojiList: makeFunctionReference<'action', { id: string }, [name: string, image: string][]>('inbox:emojiList'),
  setTask: makeFunctionReference<'mutation', { id: string; taskId: string }, unknown>('inbox:setTask'),
  people: makeFunctionReference<'action', { id: string }, Person[]>('inbox:people'),
  owners: makeFunctionReference<'action', NoArgs, Person[]>('inbox:owners'),
  slackChannels: makeFunctionReference<'action', NoArgs, ChannelList>('inbox:slackChannels'),
  thread: makeFunctionReference<'action', { id: string } & LinkWindow, ThreadMessage[] | null>('inbox:thread'),
  canvasMedia: makeFunctionReference<'action', { id: string; fileId: string }, CanvasMedia>('inbox:canvasMedia'),
  canvasPeaks: makeFunctionReference<'action', { id: string; fileId: string }, number[] | null>('inbox:canvasPeaks'),
  registerPush: makeFunctionReference<'mutation', { token: string; name?: string; language?: string }, null>('push:register'),
  pausePush: makeFunctionReference<'mutation', { token: string; until: number }, null>('push:pause'),
  setPushOff: makeFunctionReference<'mutation', { token: string; off: boolean }, null>('push:setOff'),
  unregisterPush: makeFunctionReference<'mutation', { token: string }, null>('push:unregister'),
  captains: makeFunctionReference<'action', NoArgs, Captain[]>('capy:list'),
  captain: makeFunctionReference<'action', { id: string; landing?: Landing }, CaptainView>('capy:view'),
  captainEarlier: makeFunctionReference<'action', { id: string; before: string }, CaptainEarlier>('capy:earlier'),
  sendCaptain: makeFunctionReference<'action', { id: string; text: string; clientKey: string; files?: CaptainFile[]; model?: ModelChoice }, null>('capy:send'),
  captainFileUrl: makeFunctionReference<'action', { id: string; fileId: string }, { url: string; expiresAt: string }>('capy:fileUrl'),
  resolveCapyCode: makeFunctionReference<'action', { code: string }, { issue: string } | { thread: string } | null>('capy:resolveCode'),
  capyProjects: makeFunctionReference<'action', NoArgs, { id: string; name: string }[]>('capy:projects'),
  capyModels: makeFunctionReference<'action', NoArgs, CapyModelList>('capyModels:list'),
  modelDefaults: makeFunctionReference<'query', NoArgs, ModelDefaults>('capyModels:defaults'),
  setModelDefault: makeFunctionReference<'mutation', { target: string; model: ModelChoice | null }, null>('capyModels:setDefault'),
  setCapyProject: makeFunctionReference<'mutation', { projectId: string | null }, null>('capyModels:setProject'),
  captainUpload: makeFunctionReference<'action', CaptainUploadArgs, CaptainUploadTarget>('capy:upload'),
  readCaptain: makeFunctionReference<'action', { id: string }, null>('capy:read'),
  clearCaptain: makeFunctionReference<'mutation', { id: string; cleared: boolean; needs?: boolean; crew?: number }, null>('capy:clear'),
  pinCaptain: makeFunctionReference<'mutation', { id: string; pinned: boolean }, null>('capy:pin'),
  markAnswered: makeFunctionReference<'action', { id: string; answered: boolean; captainId?: string }, null>('capy:answer'),
  liveCaptains: makeFunctionReference<'query', NoArgs, Captain[]>('capy:captains'),
  threadCaptains: makeFunctionReference<'query', NoArgs, Captain[]>('agents:captains'),
  threadFlight: makeFunctionReference<'query', NoArgs, FlightThread[]>('agents:flight'),
  workItems: makeFunctionReference<'query', NoArgs, FlightIssue[]>('agents:workItems'),
  flight: makeFunctionReference<'query', NoArgs, FlightThread[]>('capy:flight'),
  flightIssues: makeFunctionReference<'query', NoArgs, FlightIssue[]>('capy:issues'),
  issueMeta: makeFunctionReference<'query', NoArgs, IssueMeta>('capy:issueMeta'),
  crewIssues: makeFunctionReference<'query', NoArgs, CrewIssue[]>('capy:crewIssues'),
  flightHides: makeFunctionReference<'query', NoArgs, FlightHide[]>('capy:flightHides'),
  hideFlight: makeFunctionReference<'mutation', { row: string; at: number; status: string }, null>('capy:hideFlight'),
  showFlight: makeFunctionReference<'mutation', { row: string }, null>('capy:showFlight'),
  refreshFlight: makeFunctionReference<'action', NoArgs, string | null>('capy:refreshFlight'),
  attention: makeFunctionReference<'query', NoArgs, Counts>('attention:counts'),
  prefs: makeFunctionReference<'query', NoArgs, Record<string, string>>('prefs:get'),
  setPref: makeFunctionReference<'mutation', { name: string; value: string; ifUnset?: boolean }, null>('prefs:set'),
  drafts: makeFunctionReference<'query', NoArgs, DraftRow[]>('drafts:list'),
  editDraft: makeFunctionReference<'mutation', DraftEdit, DraftRow>('drafts:edit'),
  foreground: makeFunctionReference<'mutation', { hidden?: boolean }, null>('integrations:foreground'),
  canvasAnswer: makeFunctionReference<'action', { id: string; answers: Record<string, string[]> }, null>('inbox:canvasAnswer'),
  canvasOutbox: makeFunctionReference<'query', NoArgs, CanvasSend[]>('inbox:canvasOutbox'),
  sendCanvas: makeFunctionReference<'mutation', { id: string; text: string; requestId: string; files?: CanvasSendFile[] }, null>('inbox:sendCanvas'),
  retryCanvas: makeFunctionReference<'mutation', { requestId: string }, null>('inbox:retryCanvasSend'),
  dropCanvas: makeFunctionReference<'mutation', { requestId: string }, null>('inbox:dropCanvasSend'),
  startChat: makeFunctionReference<'action', StartArgs, StartResult>('canvasStart:start'),
  chatUpload: makeFunctionReference<'action', UploadArgs, UploadResult>('canvasStart:upload'),
  draftTask: makeFunctionReference<'action', { id: string; ts?: string; today: string; language?: string }, AiDraft | null>('ai:draftTask'),
  draftFromText: makeFunctionReference<'action', { text: string; docTitle: string; today: string; language?: string }, AiDraft | null>('ai:draftFromText'),
  updateEvent: makeFunctionReference<'action', { id: string } & EventPatch, unknown>('events:update'),
  createEvent: makeFunctionReference<'action', NewEvent, { id: string }>('events:create'),
  removeEvent: makeFunctionReference<'mutation', { id: string }, unknown>('events:remove'),
  restoreEvent: makeFunctionReference<'mutation', { id: string }, unknown>('events:restore'),
  capyChats: makeFunctionReference<'query', NoArgs, CapyChat[]>('capyChats:list'),
  startCapyChat: makeFunctionReference<'action', { requestId: string; text: string; model?: ModelChoice }, { id: string }>('capyChats:start'),
  refreshCapyChats: makeFunctionReference<'action', NoArgs, null>('capyChats:refresh'),
  pinCapyChat: makeFunctionReference<'mutation', { id: string; pinned: boolean }, null>('capyChats:pin'),
  archiveCapyChat: makeFunctionReference<'mutation', { id: string; archived: boolean }, null>('capyChats:archive'),
  makeAgent: makeFunctionReference<'action', MakeAgentArgs, { captainId: string; joined: boolean }>('capyChats:makeAgent'),
};

/** What "Make this an agent" sends (convex/capyChats.ts makeAgent): a Capy chat joins the agent's crew; a chat elsewhere is linked in its brief. */
export type MakeAgentArgs = { requestId: string; name: string; instructions: string; model?: ModelChoice; chatId?: string; from?: { title: string; url: string } };

export type QueryName = 'integrations:list' | 'events:range' | 'events:details' | 'inbox:list' | 'inbox:archived' | 'inbox:unreadCount' | 'agents:list' | 'agents:connections' | 'inbox:canvasOutbox' | 'capy:captains' | 'capy:flight' | 'capy:issues' | 'capy:crewIssues' | 'capy:flightHides' | 'capy:issueMeta' | 'agents:captains' | 'agents:flight' | 'agents:workItems' | 'attention:counts' | 'prefs:get' | 'drafts:list' | 'capyChats:list' | 'capyModels:defaults';
const queries = { 'integrations:list': refs.list, 'events:range': refs.range, 'events:details': refs.eventDetails, 'inbox:list': refs.inbox, 'inbox:archived': refs.archivedInbox, 'inbox:unreadCount': refs.unread, 'agents:list': refs.agents, 'agents:connections': refs.agentConnections, 'inbox:canvasOutbox': refs.canvasOutbox, 'capy:captains': refs.liveCaptains, 'capy:flight': refs.flight, 'capy:issues': refs.flightIssues, 'capy:crewIssues': refs.crewIssues, 'capy:flightHides': refs.flightHides, 'agents:captains': refs.threadCaptains, 'agents:flight': refs.threadFlight, 'agents:workItems': refs.workItems, 'capy:issueMeta': refs.issueMeta, 'attention:counts': refs.attention, 'prefs:get': refs.prefs, 'drafts:list': refs.drafts, 'capyChats:list': refs.capyChats, 'capyModels:defaults': refs.modelDefaults };

export interface IntegrationsSource {
  scope: string;
  watch<T>(query: QueryName, args: Record<string, unknown>, listener: (value: T | undefined, error: string | null) => void): () => void;
  /** What the client already holds for a query, without subscribing (undefined when nothing is cached). */
  peek?<T>(query: QueryName, args: Record<string, unknown>): T | undefined;
  /**
   * Whether the socket to the backend is up now, and a way to hear when that changes; a source without it counts as up.
   * `hold` keeps reconnect attempts quick while a send waits (shared/reconnect); `now` reconnects at once if it's down.
   */
  connection?: { up(): boolean; subscribe(listener: () => void): () => void; hold?(): () => void };
  /** Asks the backend for the provider's authorize URL and opens it with the app's `open`. */
  startConnect(provider: Provider): Promise<string>;
  /** Connects Capy with an API key, which the backend checks with Capy and stores encrypted (Settings → Agents). */
  /** `server`: the Capy server from Settings → Agents → Capy → Advanced, sent only when one is set (src/shared/capyServer.ts). */
  connectCapy(apiKey: string, server?: CapyServer): Promise<unknown>;
  disconnectCapy(): Promise<unknown>;
  disconnect(id: string): Promise<unknown>;
  setCalendar(id: string, patch: { enabled?: boolean; color?: string }): Promise<unknown>;
  /** Shows every task session as an event on this calendar, or on none (null). */
  setSessionCalendar(id: string | null): Promise<unknown>;
  /** `manual` is a Sync now button that waits for lastSyncAt to move. */
  syncNow(id?: string, manual?: boolean): Promise<unknown>;
  setRead(ids: string[], read: boolean): Promise<unknown>;
  archive(ids: string[], archived?: boolean): Promise<unknown>;
  /** Moves items to Later until `until`, or back to the Inbox now (null). */
  snooze(ids: string[], until: number | null): Promise<unknown>;
  pin(ids: string[], pinned: boolean): Promise<unknown>;
  toTask(id: string): Promise<{ taskId: string }>;
  /** Posts a reply in the Slack thread or as a comment on the Asana task, as the user. Slack returns the thread including the reply. */
  /** `requestId` stays the same across retries of one message, so the agent never gets it twice. */
  /** `attachments` are an agent reply's uploads (upload_create ids); `files` are Slack and Asana files waiting in Convex storage. */
  /** `quick` (Slack, text only): answers as soon as Slack has the message, with just that message, instead of rereading the thread. */
  reply(id: string, text: string, mentions?: Mention[], files?: { storageId: string; name: string }[], requestId?: string, attachments?: { uploadId: string }[], quick?: boolean): Promise<ThreadMessage[] | null>;
  /** A one-time URL to POST a reply attachment to; the response's storageId goes in `reply`'s files. */
  uploadUrl(): Promise<string>;
  /** A one-time URL to POST a plain chat's attachment to; the response's storageId goes with plainChats:send. */
  plainUpload(): Promise<string>;
  /** Marks the Slack thread read up to `ts`. */
  seeThread(id: string, ts: string): Promise<unknown>;
  /** Adds (on) or removes your reaction on a Slack message of the item's conversation; returns the conversation. */
  react(id: string, ts: string, name: string, on: boolean): Promise<ThreadMessage[]>;
  /** Edits your own message (a Slack ts) or Asana comment (its story gid); Slack returns the conversation, Asana null. */
  editMessage(id: string, message: string, text: string, mentions?: Mention[]): Promise<ThreadMessage[] | null>;
  /** Deletes your own message or Asana comment; Slack returns the conversation, Asana null. */
  deleteMessage(id: string, message: string): Promise<ThreadMessage[] | null>;
  /** The Slack workspace's custom emoji, name → image. */
  emoji(id: string): Promise<Record<string, string>>;
  /** Links a task made from the item and marks it read. */
  setTask(id: string, taskId: string): Promise<unknown>;
  /** Who can be @mentioned in a reply to this item. */
  people(id: string): Promise<Person[]>;
  /** Who a task can be given to: the Slack workspace and its shared channels' people. */
  owners(): Promise<Person[]>;
  /** The Slack channels you're in, for the composers' # picker; read through slackChannels.ts, which keeps them. */
  slackChannels(): Promise<ChannelList>;
  /** The Slack thread the item sits in, or null. */
  thread(id: string): Promise<ThreadMessage[] | null>;
  /** A short task written by a model from the item or one message (`ts`); null when no model is set up. */
  draftTask(id: string, ts?: string): Promise<AiDraft | null>;
  /** The same from text selected in a document. */
  draftFromText(text: string, docTitle: string): Promise<AiDraft | null>;
  /** A signed URL (and video poster) for one agent output; it expires within minutes. */
  canvasMedia(id: string, fileId: string): Promise<CanvasMedia>;
  /** An agent audio output's waveform (see shared/waveform), or null when its file can't be read for one. */
  canvasPeaks(id: string, fileId: string): Promise<number[] | null>;
  /** Saves this phone's Expo push token, so Inbox arrivals and the unread badge reach it; `name` labels it in Settings → Devices. */
  /** `language` is the phone's own, which its pushes use while the Language setting is System. */
  registerPush(token: string, name?: string, language?: string): Promise<unknown>;
  /** Silences this phone's pushes until `until` (0 resumes). */
  pausePush(token: string, until: number): Promise<unknown>;
  /** Turns this phone's pushes off or back on; the badge keeps updating. */
  setPushOff(token: string, off: boolean): Promise<unknown>;
  /** Forgets this phone's push token, so the deployment stops pushing to it. */
  unregisterPush(token: string): Promise<unknown>;
  /** Rereads your Capy Captains into the backend, which every device's capy:captains then shows. */
  captains(): Promise<Captain[]>;
  /** One Captain: what it needs from you and its recent conversation; with `landing`, once that sent message shows (or 45 s pass). */
  captain(id: string, landing?: Landing): Promise<CaptainView>;
  /** A Captain's messages before `before` (a view's `before`, or the last call's). */
  captainEarlier(id: string, before: string): Promise<CaptainEarlier>;
  /** Sends a Captain your message; `clientKey` makes a retry land once. */
  sendCaptain(id: string, text: string, clientKey: string, files?: CaptainFile[], model?: ModelChoice): Promise<unknown>;
  /** A short-lived link to a file on a Captain's message. */
  captainFileUrl(id: string, fileId: string): Promise<{ url: string; expiresAt: string }>;
  /** Which Capy issue (its code) or thread (its jam id) a code in agent text is, or null; see shared/capyLinks. */
  resolveCapyCode(code: string): Promise<{ issue: string } | { thread: string } | null>;
  /** Capy's projects, for opening a project drive link on its project's Drive page (see shared/driveFiles). */
  capyProjects?(): Promise<{ id: string; name: string }[]>;
  /** Capy's model catalog for the key's owner (GET /v1/models), for the model picker. */
  capyModels?(): Promise<CapyModelList>;
  /** Sets the workspace's default model (`workspace`) or an agent's (`agent:<captain id>`); null goes back to Capy's. */
  setModelDefault?(key: string, model: ModelChoice | null): Promise<unknown>;
  /** The Capy project new chats and agents are made in; null leaves it to Capy. */
  setCapyProject?(projectId: string | null): Promise<unknown>;
  /** Reserves one Captain attachment in Capy (POST /files); the app PUTs the bytes to `url` itself. */
  captainUpload(args: CaptainUploadArgs): Promise<CaptainUploadTarget>;
  readCaptain(id: string): Promise<unknown>;
  /** Clears a Captain from Agents in Kepler only, or brings it back. */
  clearCaptain(c: Captain, cleared: boolean): Promise<unknown>;
  pinCaptain(id: string, pinned: boolean): Promise<unknown>;
  /**
   * Counts a Captain's needs-you (or, with `captainId`, one of its crew threads') as answered in Kepler, or (`answered`
   * false) as still needing you. Capy's API can't close an ask, so Capy itself still shows it waiting.
   */
  markAnswered(id: string, answered: boolean, captainId?: string): Promise<unknown>;
  /** Rereads your Captains and their crews into the backend, which every device's capy:flight then shows. */
  refreshFlight(): Promise<unknown>;
  /** The agents panel: starts a Capy chat with your first message (convex/capyChats.ts). */
  startCapyChat?(text: string, requestId: string, model?: ModelChoice): Promise<{ id: string }>;
  /** Rereads your Capy chats from Capy into the backend. */
  refreshCapyChats?(): Promise<unknown>;
  pinCapyChat?(id: string, pinned: boolean): Promise<unknown>;
  /** Archives a Capy chat in Kepler only (Capy keeps the thread), or brings it back. */
  archiveCapyChat?(id: string, archived: boolean): Promise<unknown>;
  /** Makes a Capy Captain from a name, instructions and model, taking a Capy chat into its crew. */
  makeAgent?(args: MakeAgentArgs): Promise<{ captainId: string; joined: boolean }>;
  /** Hides an In flight row until it moves on (Clear), on every device; never touches Capy or the agent. */
  hideFlight(hide: FlightHide): Promise<unknown>;
  /** Shows a row hideFlight hid again. */
  showFlight(row: string): Promise<unknown>;
  /** Saves a setting both apps share; `ifUnset` only fills it in (moving a device's old local value over). */
  setPref(name: string, value: string, ifUnset?: boolean): Promise<unknown>;
  /** Saves a synced draft's text (draftSync.ts), merged with what's stored, and answers the stored row; Convex refuses Slack and DM drafts. */
  editDraft(edit: DraftEdit): Promise<DraftRow>;
  /** Tells the backend this app is in the foreground (Slack is checked every minute), or with `hidden` only open (convex/presence.ts). */
  foreground(hidden?: boolean): Promise<unknown>;
  /** Answers the item's agent question, as you. */
  canvasAnswer(id: string, answers: Record<string, string[]>): Promise<null>;
  /**
   * Saves a reply to an agent chat in the server's outbox, which sends it and tries again while the workspace wakes; it
   * shows in the outbox at once. The same requestId never sends twice. Rejects only when the reply can't go as it is.
   */
  sendCanvas(id: string, text: string, requestId: string, files?: CanvasSendFile[]): Promise<null>;
  /** Sends an outboxed reply that reads Not sent again. */
  retryCanvas(requestId: string): Promise<null>;
  /** Takes a reply out of the outbox (Edit, or deleting it). */
  dropCanvas(requestId: string): Promise<null>;
  /** Starts a new agent chat from a brief; the same requestId never sends twice. */
  startChat(args: StartArgs): Promise<StartResult>;
  /** Reserves one New chat attachment; the app PUTs the bytes to putUrl itself. */
  chatUpload(args: UploadArgs): Promise<UploadResult>;
  /** Marks every turn of an agent chat read (seen) or unread. */
  reviewChat(chat: ChatRef, read?: boolean): Promise<unknown>;
  /** Archives an agent chat until its next turn, or brings it back. */
  archiveChat(chat: ChatRef, archived?: boolean): Promise<unknown>;
  pinChat(chat: ChatRef, pinned: boolean): Promise<unknown>;
  /** Links an agent chat to a Kepler task, or unlinks it (null). */
  linkChat(chat: ChatRef, taskId: string | null): Promise<unknown>;
  /** Google Calendar writes; editEvents.ts applies them on screen before they land. */
  updateEvent(id: string, patch: EventPatch): Promise<unknown>;
  createEvent(input: NewEvent): Promise<{ id: string }>;
  removeEvent(id: string): Promise<unknown>;
  restoreEvent(id: string): Promise<unknown>;
  close?: () => void;
}

/** A failed sync's message, short enough for a banner line. */
export const syncError = (message: string | undefined): string => {
  const line = (message ?? 'unknown error').split('\n')[0]!.replace(new RegExp(`^${CANVAS_NAME}:\\s*`), '');
  return line.length > 120 ? `${line.slice(0, 117)}…` : line;
};

const coded = (data: unknown): { code?: unknown; message?: unknown } | null => (data && typeof data === 'object' ? (data as { code?: unknown; message?: unknown }) : null);

export function integrationError(error: unknown): string {
  if (error instanceof ConvexError) return typeof coded(error.data)?.message === 'string' ? String(coded(error.data)!.message) : String(error.data);
  if (!(error instanceof Error)) return String(error);
  if (error.message.includes('Could not find public function')) return 'Integrations aren’t deployed to this Convex backend yet.';
  return error.message.match(/Uncaught ConvexError: ([^\n]+)/)?.[1] ?? error.message.split('\n')[0];
}

/** The provider's stable refusal code, when the backend passed one on (the agent's chat_not_found…). */
export function integrationCode(error: unknown): string | undefined {
  const code = error instanceof ConvexError ? coded(error.data)?.code : undefined;
  return typeof code === 'string' ? code : undefined;
}

const SEND_TIMEOUT = 'Couldn’t reach Kepler’s server. Check your connection and send again.';

/**
 * Fails a send that hasn't answered in `ms`. Convex holds an action while its connection is down, so without this a
 * phone that lost its connection shows Sending… forever. A retry is safe: sends carry a key the far side dedupes on.
 */
export function within<T>(sending: Promise<T>, ms = 30_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(SEND_TIMEOUT)), ms);
  });
  return Promise.race([sending, late]).finally(() => clearTimeout(timer));
}

/**
 * Whether a failed send may have gone out anyway: the connection dropped while the action was out (backgrounding
 * the phone does that) or `within` gave up on it. The server runs an action it received whatever happens to the
 * socket, so the message can land after the client was told it failed.
 */
export function sendUnconfirmed(error: unknown): boolean {
  if (error instanceof ConvexError || !(error instanceof Error)) return false;
  return error.message.includes('Connection lost while action was in flight') || error.message.includes(SEND_TIMEOUT);
}

export const UNCONFIRMED_SEND = 'Couldn’t confirm it sent. Check the conversation before sending it again.';

/** Retries a send whose outcome wasn't known, for sends the far side dedupes by key (Captain messages). */
export async function sendSurely<T>(send: () => Promise<T>, tries = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await send();
    } catch (e) {
      if (!sendUnconfirmed(e)) throw e;
      if (i >= tries) throw new Error(UNCONFIRMED_SEND);
    }
  }
}

/**
 * An agent reply is kept with a "📎 2 attachments" line (shared/uploads withFiles), which the box's text never has. A
 * tagged channel is sent as <#C123|name> (channelTags.ts) and Slack hands it back as <#C123|name>, <#C123|> or #name,
 * so any channel reference counts as the same.
 */
const bare = (s: string) => s.replace(/\n\n📎 \d+ attachments?$/, '').replace(/<#[CG][A-Z0-9]+(?:\|[^>]*)?>|#[\p{L}\p{N}_-]+/gu, '#').trim().replace(/\s+/g, ' ');
const sameText = (a: string, b: string) => bare(a) === bare(b);
/** How many of your messages in a conversation read `text`; a send landed once there's one more than when it went out. */
export const sentCopies = (mine: readonly string[], text: string): number => mine.filter((m) => sameText(m, text)).length;
/** Your messages in an Inbox conversation: the Slack thread's when it's loaded, else the item's own (an agent chat's, or your Asana comments). */
export const myTexts = (item: Pick<InboxItem, 'comments'>, thread: readonly ThreadMessage[] | null): string[] =>
  thread ? thread.filter((m) => m.mine).map((m) => m.text) : (item.comments ?? []).filter((c) => c.author === 'You' || c.mine).map((c) => c.text);

/** How long a send whose outcome wasn't known waits, on screen, to show up in the conversation before its text goes back in the box. */
export const UNCONFIRMED_WAIT_MS = 20_000;
export interface HeldSend<T> { text: string; before: number; keep: T }

/**
 * A reply box's send that failed with an unknown outcome, held as sent instead of put back in the box: `onLanded`
 * once the conversation (`mine`) shows it, `onLost` once the app has been on screen UNCONFIRMED_WAIT_MS without it.
 * Time in the background doesn't count, since the conversation can't refresh then.
 */
export function useHeldSend<T>(mine: readonly string[], onLanded: (held: HeldSend<T>) => void, onLost: (held: HeldSend<T>) => void): (held: HeldSend<T>) => void {
  const [held, setHeld] = useState<HeldSend<T> | null>(null);
  const visible = useAppVisible();
  const on = useRef({ onLanded, onLost });
  on.current = { onLanded, onLost };
  const landed = !!held && sentCopies(mine, held.text) > held.before;
  useEffect(() => {
    if (!held || !landed) return;
    setHeld(null);
    on.current.onLanded(held);
  }, [held, landed]);
  useEffect(() => {
    if (!held || landed || !visible) return;
    const t = setTimeout(() => {
      setHeld(null);
      on.current.onLost(held);
    }, UNCONFIRMED_WAIT_MS);
    return () => clearTimeout(t);
  }, [held, landed, visible]);
  return setHeld;
}

/** Every copy of an inbox list the client holds: one per link window it watched lately. */
const inboxCopies = (store: OptimisticLocalStore, ref: typeof refs.inbox) => store.getAllQueries(ref).filter((q): q is { args: LinkWindow; value: InboxItem[] } => q.value !== undefined);

function patchInbox(store: OptimisticLocalStore, change: (items: InboxItem[]) => InboxItem[]): void {
  const copies = inboxCopies(store, refs.inbox);
  if (!copies.length) return;
  let delta = 0;
  for (const [i, { args, value }] of copies.entries()) {
    const next = change(value);
    store.setQuery(refs.inbox, args, next);
    if (!i) delta = next.filter(countsUnread).length - value.filter(countsUnread).length;
  }
  const count = store.getQuery(refs.unread, {});
  if (count !== undefined) store.setQuery(refs.unread, {}, Math.max(0, count + delta));
}

/** An agent turn the client holds, from Agents or the Inbox. */
const findItem = (store: OptimisticLocalStore, id: string): InboxItem | undefined =>
  store.getQuery(refs.agents, {})?.find((i) => i._id === id) ?? inboxCopies(store, refs.inbox)[0]?.value.find((i) => i._id === id);

const inChat = (i: InboxItem, chat: ChatRef) => i[CANVAS]?.canvasId === chat.canvasId && i[CANVAS].chatId === chat.chatId;

/** Applies a change to a chat's turns in both the Agents list and the Inbox. */
function patchChat(store: OptimisticLocalStore, chat: ChatRef, change: (i: InboxItem) => InboxItem): void {
  const turns = store.getQuery(refs.agents, {});
  if (turns) store.setQuery(refs.agents, {}, turns.map((i) => (inChat(i, chat) ? change(i) : i)));
  patchInbox(store, (items) => items.map((i) => (inChat(i, chat) ? change(i) : i)).filter((i) => !i.archived));
}

function patchList(store: OptimisticLocalStore, change: (list: IntegrationsList) => IntegrationsList): void {
  const list = store.getQuery(refs.list, {});
  if (list) store.setQuery(refs.list, {}, change(list));
}

export function connectIntegrations(url: string, open: (url: string) => unknown): IntegrationsSource {
  const { client, release } = holdClient(url);
  /** Whether this backend takes a link window; false once it refused one, and then reads go without it and get its links. */
  let windows = true;
  const sendable = (args: Record<string, unknown>) => (windows || !('window' in args) ? args : (({ window: _, ...rest }) => rest)(args));
  /** Calls with the current link window, and again without it if the backend is from before them. */
  const linked = async <T>(call: (w: LinkWindow) => Promise<T>): Promise<T> => {
    if (!windows) return call({});
    try {
      return await call({ window: currentLinkWindow() });
    } catch (error) {
      if (!refusesWindow(error)) throw error;
      windows = false;
      return call({});
    }
  };
  return {
    scope: url,
    connection: {
      up: () => client.connectionState().isWebSocketConnected,
      subscribe: (listener) => client.subscribeToConnectionState(() => listener()),
      hold: () => holdQuickReconnect(client),
    },
    peek: (name, args) => {
      try {
        const query = queries[name] as FunctionReference<'query'>;
        const sent = sendable(args);
        return (client.watchQuery(query, sent).localQueryResult() ?? lastResult(client, query, sent)) as never;
      } catch {
        return undefined;
      }
    },
    watch: (name, args, listener) => {
      let off = () => {};
      const subscribe = (sent: Record<string, unknown>) => {
        const query = client.watchQuery(queries[name] as FunctionReference<'query'>, sent);
        const read = () => {
          try {
            listener(query.localQueryResult() as never, null);
          } catch (error) {
            if (!('window' in sent) || !refusesWindow(error)) return listener(undefined, integrationError(error));
            windows = false;
            off();
            subscribe(sendable(args));
          }
        };
        off = query.onUpdate(read);
        read();
      };
      subscribe(sendable(args));
      return () => off();
    },
    connectCapy: (apiKey, server) => client.action(refs.connectCapy, server ? { apiKey, server } : { apiKey }),
    disconnectCapy: () => client.mutation(refs.disconnectCapy, {}),
    startConnect: async (provider) => {
      const { url: authorize } = await client.mutation(refs.startConnect, { provider });
      await open(authorize);
      return authorize;
    },
    disconnect: (id) =>
      client.mutation(refs.disconnect, { id }, {
        optimisticUpdate: (store) => {
          patchList(store, (l) => ({ ...l, connections: l.connections.filter((c) => c._id !== id), calendars: l.calendars.filter((c) => c.connectionId !== id) }));
          patchInbox(store, (items) => items.filter((i) => i.connectionId !== id));
        },
      }),
    setCalendar: (id, patch) =>
      client.mutation(refs.setCalendar, { id, ...patch }, {
        optimisticUpdate: (store) => patchList(store, (l) => ({ ...l, calendars: l.calendars.map((c) => (c._id === id ? { ...c, ...patch } : c)) })),
      }),
    setSessionCalendar: (id) =>
      client.mutation(refs.setSessionCalendar, { id }, {
        optimisticUpdate: (store) => patchList(store, (l) => ({ ...l, calendars: l.calendars.map((c) => ({ ...c, sessions: c._id === id })) })),
      }),
    syncNow: (id, manual) => client.mutation(refs.syncNow, id ? { id, ...(manual ? { manual } : {}) } : {}),
    setRead: (ids, read) =>
      client.mutation(refs.setRead, { ids, read }, {
        optimisticUpdate: (store) => patchInbox(store, (items) => items.map((i) => (ids.includes(i._id) ? { ...i, read } : i))),
      }),
    archive: (ids, archived = true) =>
      client.mutation(refs.archive, { ids, archived }, {
        optimisticUpdate: (store) => {
          const gone = inboxCopies(store, refs.archivedInbox);
          if (!archived) {
            for (const { args, value } of gone) store.setQuery(refs.archivedInbox, args, value.filter((i) => !ids.includes(i._id)));
            return;
          }
          const moving = (inboxCopies(store, refs.inbox)[0]?.value ?? []).filter((i) => ids.includes(i._id));
          patchInbox(store, (items) => items.filter((i) => !ids.includes(i._id)));
          for (const { args, value } of gone) store.setQuery(refs.archivedInbox, args, [...moving.map(({ pinnedAt: _, snoozedUntil: __, ...i }) => ({ ...i, archived: true, read: true, archivedAt: Date.now() })), ...value]);
        },
      }),
    snooze: (ids, until) =>
      client.mutation(refs.snooze, { ids, until }, {
        optimisticUpdate: (store) => {
          const later = until !== null && until > Date.now();
          patchInbox(store, (items) => items.map((i) => (!ids.includes(i._id) ? i : later ? { ...i, snoozedUntil: until, read: true, pinnedAt: undefined } : { ...i, snoozedUntil: undefined })));
        },
      }),
    pin: (ids, pinned) =>
      client.mutation(refs.pin, { ids, pinned }, {
        optimisticUpdate: (store) => patchInbox(store, (items) => items.map((i) => (ids.includes(i._id) ? { ...i, pinnedAt: pinned ? Date.now() : undefined } : i))),
      }),
    toTask: (id) =>
      client.mutation(refs.toTask, { id }),
    reply: (id, text, mentions, files, requestId, attachments, quick) => linked((w) => client.action(refs.reply, { id, text, ...(mentions?.length ? { mentions } : {}), ...(files?.length ? { files } : {}), ...(requestId ? { requestId } : {}), ...(attachments?.length ? { attachments } : {}), ...(quick ? { quick } : {}), ...w })),
    uploadUrl: () => client.mutation(refs.uploadUrl, {}),
    plainUpload: () => client.mutation(refs.plainUpload, {}),
    seeThread: (id, ts) => client.mutation(refs.seeThread, { id, ts }),
    react: (id, ts, name, on) => linked((w) => client.action(refs.react, { id, ts, name, on, ...w })),
    editMessage: (id, message, text, mentions) => linked((w) => client.action(refs.editMessage, { id, message, text, ...(mentions?.length ? { mentions } : {}), ...w })),
    deleteMessage: (id, message) => linked((w) => client.action(refs.deleteMessage, { id, message, ...w })),
    emoji: async (id) => Object.fromEntries(await client.action(refs.emojiList, { id })),
    setTask: (id, taskId) => client.mutation(refs.setTask, { id, taskId }),
    people: (id) => client.action(refs.people, { id }),
    owners: () => client.action(refs.owners, {}),
    slackChannels: () => client.action(refs.slackChannels, {}),
    thread: (id) => linked((w) => client.action(refs.thread, { id, ...w })),
    canvasMedia: (id, fileId) => client.action(refs.canvasMedia, { id, fileId }),
    canvasPeaks: (id, fileId) => client.action(refs.canvasPeaks, { id, fileId }),
    registerPush: (token, name, language) => client.mutation(refs.registerPush, { token, ...(name ? { name } : {}), ...(language ? { language } : {}) }),
    pausePush: (token, until) => client.mutation(refs.pausePush, { token, until }),
    setPushOff: (token, off) => client.mutation(refs.setPushOff, { token, off }),
    unregisterPush: (token) => client.mutation(refs.unregisterPush, { token }),
    captains: () => client.action(refs.captains, {}),
    refreshFlight: () => client.action(refs.refreshFlight, {}),
    startCapyChat: (text, requestId, model) => client.action(refs.startCapyChat, { text, requestId, ...(model ? { model } : {}) }),
    refreshCapyChats: () => client.action(refs.refreshCapyChats, {}),
    pinCapyChat: (id, pinned) => client.mutation(refs.pinCapyChat, { id, pinned }),
    archiveCapyChat: (id, archived) =>
      client.mutation(refs.archiveCapyChat, { id, archived }, {
        optimisticUpdate: (store) => {
          const chats = store.getQuery(refs.capyChats, {});
          if (chats) store.setQuery(refs.capyChats, {}, chats.map((c) => (c.id !== id ? c : archived ? { ...c, archived: true, pinnedAt: undefined } : (({ archived: _a, ...rest }) => rest)(c))));
        },
      }),
    makeAgent: (args) => client.action(refs.makeAgent, { ...args }),
    hideFlight: ({ row, at, status }) => client.mutation(refs.hideFlight, { row, at, status }),
    showFlight: (row) => client.mutation(refs.showFlight, { row }),
    captain: (id, landing) => client.action(refs.captain, landing ? { id, landing } : { id }),
    captainEarlier: (id, before) => client.action(refs.captainEarlier, { id, before }),
    sendCaptain: (id, text, clientKey, files, model) => within(client.action(refs.sendCaptain, { id, text, clientKey, ...(files?.length ? { files } : {}), ...(model ? { model } : {}) })),
    captainFileUrl: (id, fileId) => client.action(refs.captainFileUrl, { id, fileId }),
    resolveCapyCode: (code) => client.action(refs.resolveCapyCode, { code }),
    capyProjects: () => client.action(refs.capyProjects, {}),
    capyModels: () => client.action(refs.capyModels, {}),
    setModelDefault: (k, model) =>
      client.mutation(refs.setModelDefault, { target: k, model }, {
        optimisticUpdate: (store) => {
          const cur = store.getQuery(refs.modelDefaults, {});
          if (!cur) return;
          const agents = { ...cur.agents };
          if (k.startsWith('agent:')) {
            if (model) agents[k.slice(6)] = model;
            else delete agents[k.slice(6)];
          }
          store.setQuery(refs.modelDefaults, {}, { ...cur, agents, ...(k === 'workspace' ? { workspace: model } : {}) });
        },
      }),
    setCapyProject: (projectId) =>
      client.mutation(refs.setCapyProject, { projectId }, {
        optimisticUpdate: (store) => {
          const cur = store.getQuery(refs.modelDefaults, {});
          if (cur) store.setQuery(refs.modelDefaults, {}, { ...cur, projectId });
        },
      }),
    captainUpload: (args) => client.action(refs.captainUpload, { ...args }),
    readCaptain: (id) => client.action(refs.readCaptain, { id }),
    clearCaptain: (c, cleared) =>
      client.mutation(refs.clearCaptain, { id: c.id, cleared, needs: c.needsYou, crew: c.crewNeedsYou }, {
        optimisticUpdate: (store) => {
          for (const ref of [refs.liveCaptains, refs.threadCaptains]) {
            const list = store.getQuery(ref, {});
            if (list) store.setQuery(ref, {}, list.map((x) => (x.id === c.id ? { ...x, cleared, ...(cleared ? { pinnedAt: undefined } : {}) } : x)));
          }
        },
      }),
    markAnswered: (id, answered, captainId) => client.action(refs.markAnswered, { id, answered, ...(captainId ? { captainId } : {}) }),
    pinCaptain: (id, pinned) =>
      client.mutation(refs.pinCaptain, { id, pinned }, {
        optimisticUpdate: (store) => {
          for (const ref of [refs.liveCaptains, refs.threadCaptains]) {
            const list = store.getQuery(ref, {});
            if (list) store.setQuery(ref, {}, list.map((x) => (x.id === id ? { ...x, pinnedAt: pinned ? Date.now() : undefined } : x)));
          }
        },
      }),
    setPref: (name, value, ifUnset) =>
      client.mutation(refs.setPref, { name, value, ...(ifUnset ? { ifUnset } : {}) }, {
        optimisticUpdate: (store) => {
          const prefs = store.getQuery(refs.prefs, {});
          if (prefs && !(ifUnset && name in prefs)) store.setQuery(refs.prefs, {}, { ...prefs, [name]: value });
        },
      }),
    editDraft: (edit) => client.mutation(refs.editDraft, { ...edit }),
    foreground: (hidden) => client.mutation(refs.foreground, hidden ? { hidden } : {}),
    canvasAnswer: (id, answers) => client.action(refs.canvasAnswer, { id, answers }),
    sendCanvas: (id, text, requestId, files) =>
      client.mutation(refs.sendCanvas, { id, text, requestId, ...(files?.length ? { files } : {}) }, {
        optimisticUpdate: (store) => {
          const rows = store.getQuery(refs.canvasOutbox, {}), item = findItem(store, id);
          if (!rows || !item?.[CANVAS] || rows.some((r) => r.requestId === requestId)) return;
          store.setQuery(refs.canvasOutbox, {}, [...rows, { _id: requestId, itemId: id, canvasId: item[CANVAS].canvasId, chatId: item[CANVAS].chatId, requestId, text: text.trim(), ...(files?.length ? { files } : {}), state: 'sending', createdAt: Date.now() }]);
        },
      }),
    retryCanvas: (requestId) =>
      client.mutation(refs.retryCanvas, { requestId }, {
        optimisticUpdate: (store) => {
          const rows = store.getQuery(refs.canvasOutbox, {});
          if (rows) store.setQuery(refs.canvasOutbox, {}, rows.map((r) => (r.requestId === requestId ? { ...r, state: 'sending' as const, error: undefined, code: undefined } : r)));
        },
      }),
    dropCanvas: (requestId) =>
      client.mutation(refs.dropCanvas, { requestId }, {
        optimisticUpdate: (store) => {
          const rows = store.getQuery(refs.canvasOutbox, {});
          if (rows) store.setQuery(refs.canvasOutbox, {}, rows.filter((r) => r.requestId !== requestId));
        },
      }),
    startChat: (args) => client.action(refs.startChat, { ...args }),
    chatUpload: (args) => client.action(refs.chatUpload, { ...args }),
    draftTask: (id, ts) => client.action(refs.draftTask, { id, today: todayKey(), language: lang(), ...(ts ? { ts } : {}) }),
    draftFromText: (text, docTitle) => client.action(refs.draftFromText, { text, docTitle, today: todayKey(), language: lang() }),
    updateEvent: (id, patch) => client.action(refs.updateEvent, { id, ...patch }),
    createEvent: (input) => client.action(refs.createEvent, { ...input }),
    removeEvent: (id) => client.mutation(refs.removeEvent, { id }),
    restoreEvent: (id) => client.mutation(refs.restoreEvent, { id }),
    reviewChat: (chat, read = true) =>
      client.mutation(refs.reviewChat, { ...chat, read }, { optimisticUpdate: (store) => patchChat(store, chat, (i) => ({ ...i, read })) }),
    archiveChat: (chat, archived = true) =>
      client.mutation(refs.archiveChat, { ...chat, archived }, { optimisticUpdate: (store) => patchChat(store, chat, (i) => ({ ...i, archived, ...(archived ? { read: true, pinnedAt: undefined } : { keptAt: Date.now() }) })) }),
    pinChat: (chat, pinned) =>
      client.mutation(refs.pinChat, { ...chat, pinned }, { optimisticUpdate: (store) => patchChat(store, chat, (i) => ({ ...i, pinnedAt: pinned ? Date.now() : undefined })) }),
    linkChat: (chat, taskId) =>
      client.mutation(refs.linkChat, { ...chat, taskId }, {
        optimisticUpdate: (store) => patchChat(store, chat, (i) => {
          const { taskId: _, ...rest } = i;
          return taskId ? { ...rest, taskId } : rest;
        }),
      }),
    close: release,
  };
}

let shared: { url: string; source: IntegrationsSource; users: number } | null = null;

/** The shared integrations connection, for code outside React. */
export const getIntegrationsSource = (): IntegrationsSource | null => shared?.source ?? null;

/** The shared integrations connection for a deployment, or null before Convex is set up. */
export function useIntegrationsSourceFor(url: string | undefined, open: (url: string) => unknown): IntegrationsSource | null {
  const [source, setSource] = useState<IntegrationsSource | null>(() => (url && shared && shared.url === url ? shared.source : null));
  useEffect(() => {
    if (!url) {
      setSource(null);
      return;
    }
    const connection = shared && shared.url === url ? shared : (shared = { url, source: connectIntegrations(url, open), users: 0 });
    connection.users++;
    setSource(connection.source);
    return () => {
      connection.users--;
      queueMicrotask(() => {
        if (connection.users) return;
        connection.source.close?.();
        if (shared === connection) shared = null;
      });
    };
  }, [url, open]);
  return source;
}

interface WatchState<T> { value: T | undefined; error: string | null }
const idle: WatchState<never> = { value: undefined, error: null };
const noSubscribe = () => () => {};
const getIdle = () => idle;

/**
 * A live query's value. With `keep`, new args on the same source and query (the next link window) show the last value
 * until theirs arrives, instead of going back to loading.
 */
function useWatch<T>(source: IntegrationsSource | null, name: QueryName, args: Record<string, unknown>, keep = false): WatchState<T> {
  const argsKey = JSON.stringify(args);
  const last = useRef<{ source: IntegrationsSource; name: QueryName; value: T } | null>(null);
  const store = useMemo(() => {
    if (!source) return null;
    const cached = source.peek?.<T>(name, JSON.parse(argsKey) as Record<string, unknown>);
    const held = keep && last.current?.source === source && last.current.name === name ? last.current.value : undefined;
    let state: WatchState<T> = cached !== undefined ? { value: cached, error: null } : held !== undefined ? { value: held, error: null } : idle;
    return {
      subscribe: (changed: () => void) =>
        source.watch<T>(name, JSON.parse(argsKey) as Record<string, unknown>, (value, error) => {
          const next = { value: value ?? state.value, error };
          if (next.value === state.value && next.error === state.error) return;
          state = next;
          changed();
        }),
      get: () => state,
    };
  }, [source, name, argsKey]);
  const state = useSyncExternalStore(store?.subscribe ?? noSubscribe, store?.get ?? getIdle, store?.get ?? getIdle);
  if (source && state.value !== undefined) last.current = { source, name, value: state.value };
  return state;
}

const none: never[] = [];

/** The model defaults Kepler keeps (the workspace's, each agent's, the Capy project); null until the backend answers. */
export function useModelDefaultsFrom(source: IntegrationsSource | null): ModelDefaults | null {
  return useWatch<ModelDefaults>(source, 'capyModels:defaults', {}).value ?? null;
}

/** How long Capy's model catalog is reused before the picker asks again. */
export const CAPY_MODELS_KEPT_MS = 10 * 60_000;
type ModelsState = { list: CapyModelList | null; error: string | null; loading: boolean };
let modelsCache: { source: IntegrationsSource; at: number; state: ModelsState; asking: Promise<void> | null } | null = null;
const modelsListeners = new Set<() => void>();
const noModels: ModelsState = { list: null, error: null, loading: false };

/** Asks Capy for its model catalog unless a fresh one (or a request) is already here; every picker shares the answer. */
function loadCapyModels(source: IntegrationsSource, force = false): void {
  const c = modelsCache?.source === source ? modelsCache : null;
  if (c?.asking || (!force && c?.state.list && Date.now() - c.at < CAPY_MODELS_KEPT_MS)) return;
  const set = (state: ModelsState, asking: Promise<void> | null) => {
    modelsCache = { source, at: state.list ? Date.now() : (c?.at ?? 0), state, asking };
    modelsListeners.forEach((l) => l());
  };
  const asking = (source.capyModels?.() ?? Promise.reject(new Error('This build can’t read Capy’s models'))).then(
    (list) => set({ list, error: null, loading: false }, null),
    (e: unknown) => set({ list: c?.state.list ?? null, error: integrationError(e), loading: false }, null),
  );
  set({ list: c?.state.list ?? null, error: null, loading: true }, asking);
}

/** Capy's model catalog, read once and kept for CAPY_MODELS_KEPT_MS across every picker; `retry` asks again after an error. */
export function useCapyModelsFrom(source: IntegrationsSource | null): ModelsState & { retry: () => void } {
  const subscribe = useCallback((l: () => void) => {
    modelsListeners.add(l);
    return () => void modelsListeners.delete(l);
  }, []);
  const read = useCallback(() => (source && modelsCache?.source === source ? modelsCache.state : noModels), [source]);
  const state = useSyncExternalStore(subscribe, read, read);
  useEffect(() => {
    if (source) loadCapyModels(source);
  }, [source]);
  const retry = useCallback(() => source && loadCapyModels(source, true), [source]);
  return { ...state, retry };
}

export function useIntegrationsFrom(source: IntegrationsSource | null): IntegrationsList & { ready: boolean; error: string | null; source: IntegrationsSource | null } {
  const { value, error } = useWatch<IntegrationsList>(source, 'integrations:list', {});
  const web = value?.connections.find((c) => c.provider === CANVAS)?.web;
  useEffect(() => setAgentHome(web), [web]);
  return { providers: value?.providers ?? none, connections: value?.connections ?? none, calendars: value?.calendars ?? none, ready: value !== undefined, error, source };
}

/** The Archived tab's items, watched only while `on` (the tab is open). */
export function useArchivedFrom(source: IntegrationsSource | null, on: boolean): { items: InboxItem[]; ready: boolean } {
  const { value } = useWatch<InboxItem[]>(on ? source : null, 'inbox:archived', { window: useLinkWindow() }, true);
  return { items: value ?? none, ready: value !== undefined };
}

export function useInboxFrom(source: IntegrationsSource | null): { items: InboxItem[]; unread: number; ready: boolean; error: string | null; source: IntegrationsSource | null } {
  const { value, error } = useWatch<InboxItem[]>(source, 'inbox:list', { window: useLinkWindow() }, true);
  const items = value ?? none;
  const unread = useMemo(() => inboxUnread(items), [items]);
  return { items, unread, ready: value !== undefined, error, source };
}

const alwaysUp = () => true;

/** Whether the connection to the backend is up; anything sent while it's down waits on this device until it's back. */
export function useConnectedFrom(source: IntegrationsSource | null): boolean {
  const c = source?.connection;
  return useSyncExternalStore(c?.subscribe ?? noSubscribe, c?.up ?? alwaysUp, c?.up ?? alwaysUp);
}

/**
 * Every agent reply in the outbox, live, with the ones this device sent that the server hasn't saved yet (sendCanvasFrom),
 * so a reply sent offline before a relaunch is still drawn; the chats draw theirs with chatSends.
 */
export function useCanvasOutboxFrom(source: IntegrationsSource | null): CanvasSend[] {
  const rows = useWatch<CanvasSend[]>(source, 'inbox:canvasOutbox', {}).value ?? none;
  const held = useSyncExternalStore(subscribeCanvas, heldCanvasOf, heldCanvasOf);
  return useMemo(() => {
    const extra = held.filter((h) => !rows.some((r) => r.requestId === h.requestId));
    return extra.length ? [...rows, ...extra.map((h): CanvasSend => ({ _id: h.requestId, itemId: h.itemId, canvasId: h.canvasId, chatId: h.chatId, requestId: h.requestId, text: h.text, ...(h.files ? { files: h.files } : {}), state: 'sending', createdAt: h.at }))] : rows;
  }, [rows, held]);
}

/** Agent chats for Agents, read through every turn rather than the Inbox's newest 300 rows; `now` re-derives Working and Stale. */
/** `clearAfter` is how long a finished chat you've read stays in the list (CLEAR_AFTER) before it moves to `archived`. */
export function useAgentsFrom(source: IntegrationsSource | null, now: number, clearAfter = Infinity): { chats: Chat[]; archived: Chat[]; ready: boolean; error: string | null; source: IntegrationsSource | null } {
  const { value, error } = useWatch<InboxItem[]>(source, 'agents:list', {});
  const { chats, archived } = useMemo(() => agentLists(value ?? none, now, clearAfter), [value, now, clearAfter]);
  return { chats, archived, ready: value !== undefined, error, source };
}

/* ---------- Capy Captains ---------- */

/**
 * Capy has no push, so each app asks the backend to reread Captains on a timer (often while on screen, rarely
 * otherwise) and a cron does the same. What every device shows is the backend's copy, read live, so a Captain
 * cleared or read on one device clears on the other at once.
 */
let refreshing: Promise<string | null> | null = null;
let refreshedAt = 0;
function refreshCaptains(source: IntegrationsSource): Promise<string | null> {
  refreshing ??= source.captains().then(
    () => null,
    (e: unknown) => integrationError(e),
  ).finally(() => {
    refreshedAt = Date.now();
    refreshing = null;
  });
  return refreshing;
}

/** Clears or restores a Captain, on screen at once on this device and live on the others. */
export function clearCaptainFrom(source: IntegrationsSource, captain: Captain, cleared: boolean): Promise<void> {
  return source.clearCaptain(captain, cleared).then(() => undefined);
}

/**
 * Your Captains (null until the backend answers). While `onScreen` and the app is visible, the backend rereads Capy
 * every CAPTAINS_REFRESH (once across every view that asks); otherwise the live query shows what the server's poll stored.
 */
/**
 * The agents you've connected (agents:connections), null until the backend answers or while it doesn't have the query
 * yet, so callers keep their old behaviour against an older deployment.
 */
export function useAgentConnectionsFrom(source: IntegrationsSource | null): AgentConnection[] | null {
  return useWatch<AgentConnection[]>(source, 'agents:connections', {}).value ?? null;
}

/**
 * Points this app's Capy links (capyWeb) at the Capy server the connection was saved with, or at capy.ai with none,
 * once the connections list arrives. Each app calls it at its root, so every link built after that uses the server.
 */
export function useCapyWebFrom(source: IntegrationsSource | null): void {
  const connections = useAgentConnectionsFrom(source);
  if (connections) setCapyWeb(connections.find((c) => c.kind === 'capy')?.server?.web);
}

/**
 * The agents panel: your Capy chats, newest first, reread from Capy at the Captains list's pace while the panel
 * is on screen and the app visible (one capyChats:refresh each CAPTAINS_REFRESH); nothing rereads them otherwise.
 */
export function useCapyChatsFrom(source: IntegrationsSource | null, onScreen: boolean): { chats: CapyChat[] | null; error: string | null } {
  const { value, error } = useWatch<CapyChat[]>(source, 'capyChats:list', {});
  const visible = useAppVisible();
  const live = onScreen && visible && !!source?.refreshCapyChats;
  useEffect(() => {
    if (!source?.refreshCapyChats || !live) return;
    const run = () => void source.refreshCapyChats!().catch(() => undefined);
    run();
    const t = setInterval(run, CAPTAINS_REFRESH);
    return () => clearInterval(t);
  }, [source, live]);
  return { chats: value ?? null, error };
}

/**
 * Which tables an app reads its Captains and In flight from: the old Capy tables (the phone, until it moves), or the
 * normalised agentThreads and agentWorkItems (the Mac). Both hold the same rows; see convex/agentTables.ts.
 */
export type AgentReads = 'capy' | 'agents';

export function useCaptainsFrom(source: IntegrationsSource | null, onScreen: boolean, reads: AgentReads = 'capy'): { captains: Captain[] | null; error: string | null; refresh: () => void } {
  const { value, error } = useWatch<Captain[]>(source, reads === 'agents' ? 'agents:captains' : 'capy:captains', {});
  const [failed, setFailed] = useState<string | null>(null);
  const visible = useAppVisible();
  const live = onScreen && visible;
  useEffect(() => {
    if (!source || !live) return;
    let on = true;
    const run = () => captainsRefreshDue(true, Date.now(), refreshedAt) && void refreshCaptains(source).then((e) => on && setFailed(e));
    run();
    const t = setInterval(run, CAPTAINS_REFRESH);
    return () => {
      on = false;
      clearInterval(t);
    };
  }, [source, live]);
  return { captains: value ?? null, error: failed ?? error, refresh: () => source && void refreshCaptains(source).then(setFailed) };
}

let flightRefresh: Promise<string | null> | null = null;

/** When this app's last In flight refresh read everything from Capy; null until one has. */
let flightReadAt: number | null = null;

/** The In flight refresh that just failed: why, and when one last read everything (null if none has since launch). */
export interface FlightStale { error: string; readAt: number | null }

/** What In flight says, quietly, while its rows may be old: "Couldn’t reach Capy · updated 3m ago". */
export function flightStaleLine({ error, readAt }: FlightStale, now: number): string {
  const what = error === TASKS_UNREAD ? t('agents.inflight.tasksUnread') : /API key|isn’t connected/.test(error) ? error : t('agents.inflight.unreachable');
  return readAt === null ? what : t('agents.inflight.staleLine', { error: what, ago: ago(readAt, now) });
}

/**
 * Your Captains' crew threads in flight, the issues their crews are on (`crew`, read from capy:crewIssues whichever
 * tables `reads` names) and your open Capy issues (null until the backend answers). While `open`
 * and the app is visible, the backend rereads Capy every FLIGHT_REFRESH (once across every view that asks), which also
 * counts as the Captains list's refresh; otherwise the live queries show what the last read stored. `stale` is set
 * from a refresh that fails until one works, each failure a new value, so the line saying how old the rows are keeps
 * up without a timer of its own.
 */
export function useFlightFrom(source: IntegrationsSource | null, open: boolean, reads: AgentReads = 'capy'): { threads: FlightThread[] | null; crew: CrewIssue[] | null; hides: FlightHide[]; issues: FlightIssue[] | null; meta: IssueMeta | null; error: string | null; stale: FlightStale | null } {
  const { value, error } = useWatch<FlightThread[]>(source, reads === 'agents' ? 'agents:flight' : 'capy:flight', {});
  const issues = useWatch<FlightIssue[]>(source, reads === 'agents' ? 'agents:workItems' : 'capy:issues', {}).value ?? null;
  const crew = useWatch<CrewIssue[]>(source, 'capy:crewIssues', {}).value ?? null;
  const hides = useWatch<FlightHide[]>(source, 'capy:flightHides', {}).value ?? NO_HIDES;
  const meta = useWatch<IssueMeta>(source, 'capy:issueMeta', {}).value ?? null;
  const [stale, setStale] = useState<FlightStale | null>(null);
  const visible = useAppVisible();
  const live = open && visible;
  useEffect(() => {
    if (!source || !live) return;
    let on = true;
    const run = () => {
      flightRefresh ??= source.refreshFlight().then((r) => (typeof r === 'string' ? r : ((flightReadAt = Date.now()), null)), (e: unknown) => integrationError(e)).finally(() => {
        refreshedAt = Date.now();
        flightRefresh = null;
      });
      void flightRefresh.then((e) => on && setStale(e === null ? null : { error: e, readAt: flightReadAt }));
    };
    run();
    const t = setInterval(run, FLIGHT_REFRESH);
    return () => {
      on = false;
      clearInterval(t);
    };
  }, [source, live]);
  return { threads: value ?? null, crew, hides, issues, meta, error: stale?.error ?? error, stale };
}

const NO_HIDES: FlightHide[] = [];

/** Rows you cleared or undid here that the backend hasn't confirmed yet: a hide, or null for one shown again. */
let hideEdits: ReadonlyMap<string, FlightHide | null> = new Map();
const hideListeners = new Set<() => void>();
const setHideEdits = (next: ReadonlyMap<string, FlightHide | null>) => {
  hideEdits = next;
  for (const l of hideListeners) l();
};

/** The rows you’ve cleared that In flight leaves out (hiddenRow): the backend's, with this app's unconfirmed edits on top. */
export function useFlightHides(stored: readonly FlightHide[]): ReadonlyMap<string, FlightHide> {
  const edits = useSyncExternalStore((l) => (hideListeners.add(l), () => void hideListeners.delete(l)), () => hideEdits, () => hideEdits);
  return useMemo(() => {
    const out = new Map(stored.map((h) => [h.row, h]));
    for (const [row, h] of edits) if (h) out.set(row, h);
    else out.delete(row);
    return out;
  }, [stored, edits]);
}

/** Applies a hide (or null, to show the row) at once, writes it, and drops the edit once the backend has it either way. */
function editHide(source: IntegrationsSource, row: string, hide: FlightHide | null): Promise<string | null> {
  setHideEdits(new Map(hideEdits).set(row, hide));
  const drop = () => {
    if (hideEdits.get(row) !== hide) return;
    const next = new Map(hideEdits);
    next.delete(row);
    setHideEdits(next);
  };
  return (hide ? source.hideFlight(hide) : source.showFlight(row)).then(
    () => (drop(), null),
    (e: unknown) => (drop(), integrationError(e)),
  );
}

/**
 * Clears an In flight row, any row (a crew thread, an agent chat, or a Capy issue, yours or a Captain's): hides it at
 * once, until it moves on (hiddenRow), on every device, as one undo step said in a toast with Undo. It never touches
 * Capy or the agent: an issue keeps its state. An issue's hide holds its state and its updatedAt (`since`), so a change to
 * either brings it back. If the backend refuses, the row comes back and the step goes; an undo shows it again.
 */
export function hideFlightUndoable(source: IntegrationsSource, row: FlightRow, ui: MoveUndoUi): Promise<void> {
  const hide: FlightHide = { row: row.key, at: row.since ?? 0, status: row.issue?.state ?? row.status };
  let forward: Promise<string | null> = Promise.resolve(null);
  const drop = ui.pushUndoStep(async () => {
    if (await forward) return false;
    const e = await editHide(source, row.key, null);
    if (e) ui.failed(t('agents.inflight.bringBackFailed', { title: row.title, error: e }));
    return !e;
  });
  ui.moved(t('agents.inflight.cleared', { title: row.title }));
  forward = editHide(source, row.key, hide);
  return forward.then((e) => {
    if (!e) return;
    drop();
    ui.invalidateToastUndo();
    ui.failed(t('agents.inflight.clearFailed', { title: row.title, error: e }));
  });
}

/** Each app's undo stack and toasts, which hideFlightUndoable reports through. */
export interface MoveUndoUi {
  pushUndoStep(revert: () => Promise<boolean>): () => void;
  invalidateToastUndo(): void;
  /** The toast with Undo, like “Design tool setup” cleared. */
  moved(text: string): void;
  failed(text: string): void;
}

/** In flight's groups with each row that just finished kept in place, done, then leaving (withLeaving); both apps draw these. */
export function useFlightLeaving(groups: FlightGroup[]): FlightGroup[] {
  const held = useRef<{ shown: FlightGroup[]; leaving: Leaving }>({ shown: [], leaving: new Map() });
  const [tick, setTick] = useState(0);
  const out = useMemo(() => {
    const next = withLeaving(held.current.shown, groups, held.current.leaving, Date.now());
    held.current = { shown: next.groups, leaving: next.leaving };
    return next.groups;
  }, [groups, tick]);
  useEffect(() => {
    const at = nextLeave(held.current.leaving, Date.now());
    if (at === null) return;
    const t = setTimeout(() => setTick((n) => n + 1), Math.max(0, at - Date.now()) + 20);
    return () => clearTimeout(t);
  }, [out]);
  return out;
}

/** Every counter and badge as the backend counts them, and the notified items you've handled; null until it answers. */
export function useAttentionFrom(source: IntegrationsSource | null): Counts | null {
  return useWatch<Counts>(source, 'attention:counts', {}).value ?? null;
}

/** Keeps the synced drafts in step with the Convex `drafts` table: one live query, written through on each typing pause. */
export function useDraftSyncFrom(source: IntegrationsSource | null, sync: DraftSync): void {
  const { value } = useWatch<DraftRow[]>(source, 'drafts:list', {});
  useEffect(() => (source ? sync.connect((edit) => source.editDraft(edit)) : undefined), [source, sync]);
  useEffect(() => {
    if (value) sync.receive(value);
  }, [value, sync]);
}

/** The settings both apps share, as the backend holds them; undefined until it answers. */
export const usePrefsFrom = (source: IntegrationsSource | null): Record<string, string> | undefined => useWatch<Record<string, string>>(source, 'prefs:get', {}).value;

/**
 * Keeps a setting both apps share in step with this device's copy: the backend's value wins whenever it changes,
 * and the first time a device finds it unset it moves its local value over, so nothing you'd set resets.
 */
export function useSharedPrefFrom(source: IntegrationsSource | null, name: string, local: string, apply: (value: string) => void, replaced?: string): void {
  const { value } = useWatch<Record<string, string>>(source, 'prefs:get', {});
  const remote = value?.[name];
  const loaded = value !== undefined;
  useEffect(() => {
    if (!source || !loaded) return;
    // A stored copy of a retired default (an older build wrote `3d`) moves to the current one. A value someone
    // picked, including one that happens to equal the new default, is left alone.
    if (remote === replaced && local !== replaced) void source.setPref(name, local, true).catch(() => undefined);
    else if (remote === undefined && local !== replaced) void source.setPref(name, local, true).catch(() => undefined);
    else if (remote !== undefined && remote !== local) apply(remote);
  }, [source, loaded, remote]);
}

/**
 * On System, tells the backend this device's own language when the stored one differs, for what the server writes with no
 * device asking, such as Captain summaries (convex/prefs.ts userLanguage). A write only on a change, so no polling.
 */
export function useDeviceLanguageFrom(source: IntegrationsSource | null, pref: LanguagePref, device: Lang): void {
  const prefs = usePrefsFrom(source);
  const loaded = prefs !== undefined, stored = prefs?.[DEVICE_LANGUAGE_PREF];
  useEffect(() => {
    if (!source || !loaded || pref !== 'system' || stored === device) return;
    void source.setPref(DEVICE_LANGUAGE_PREF, device).catch(() => undefined);
  }, [source, loaded, pref, stored, device]);
}

/**
 * Tells the backend this device's time zone when the app comes to the front, and each minute while it stays there,
 * whenever it isn't the one stored, so the zone Kepler works in follows the device you used last (src/shared/timeZone.ts).
 * Not on every change of the stored value: two devices in different zones would otherwise keep overwriting each other.
 */
export function useReportZoneFrom(source: IntegrationsSource | null): void {
  const visible = useAppVisible();
  const { value } = useWatch<Record<string, string>>(source, 'prefs:get', {});
  const stored = useRef<string | undefined>(undefined);
  stored.current = value?.[ZONE_PREFS.device];
  const loaded = value !== undefined;
  useEffect(() => {
    if (!source || !loaded || !visible) return;
    const report = () => {
      const here = deviceZone();
      if (stored.current !== here) void source.setPref(ZONE_PREFS.device, here).catch(() => undefined);
    };
    report();
    const t = setInterval(report, FOREGROUND_EVERY);
    return () => clearInterval(t);
  }, [source, loaded, visible]);
}

/** How often an app in the foreground says so (convex integrations:foreground); it counts for 2.5 minutes. */
export const FOREGROUND_EVERY = 60_000;

/** How often an app that runs hidden (the Mac with its window closed) says it's still open; it counts for 12 minutes (convex/presence.ts). */
export const OPEN_EVERY = 5 * 60_000;

/**
 * The heartbeat the backend paces its syncs and Captain poll by: at once and every minute while the app is visible,
 * at once and every 5 minutes while it runs hidden. With no app open and no phone registered for pushes, the backend
 * backs off until the next beat.
 */
export function useForegroundFrom(source: IntegrationsSource | null): void {
  const visible = useAppVisible();
  useEffect(() => {
    if (!source) return;
    const beat = () => void source.foreground(!visible).catch(() => undefined);
    beat();
    const t = setInterval(beat, visible ? FOREGROUND_EVERY : OPEN_EVERY);
    return () => clearInterval(t);
  }, [source, visible]);
}

/** A message just sent to a Captain, which capy:view waits to see in the transcript. */
export type Landing = Pick<PendingCaptainSend, 'text' | 'before'> & { key?: string };

/** The hook's own state for one Captain: the view, earlier messages you scrolled up for, and where those continue. */
type CaptainState = { id: string; view: CaptainView | null; error: string | null; earlier: CaptainMessage[]; before: string | null | undefined; loading: boolean };

const blankCaptain = (id: string): CaptainState => ({ id, view: null, error: null, earlier: [], before: undefined, loading: false });

/** Where an app keeps each Captain's last view, or its messages still on their way, between launches. */
export interface CaptainViewStore { read(id: string): string | null; write(id: string, json: string): void }

/**
 * Each Captain's last view, so a chat opens drawn at once from what it showed last time and refreshes behind. Reads
 * of the same Captain share one call, so a row's press-in prefetch and the chat it opens make one capy:view.
 */
const captainViews = new Map<string, CaptainView>();
const captainReads = new Map<string, Promise<CaptainView>>();
const captainWritten = new Map<string, string>();
const captainReadAt = new Map<string, number>();
/**
 * A chat opened without a read already on its way (a row's press-in or mouse-down starts one) waits this long before
 * its first read, so arrowing through five Captains reads only the one you stop on.
 */
export const CAPTAIN_SETTLE_MS = 120;
/** A prefetch skips a Captain read this recently, so a finger resting on rows while the list scrolls costs at most one read each. */
const PREFETCH_FRESH = 15_000;
let captainStore: CaptainViewStore | null = null;
let sendStore: CaptainViewStore | null = null;

/**
 * Keeps each Captain's last view in `store` (the phone's cache folder; the Mac keeps views in memory only), and its sends there too unless keepCaptainSends names another.
 * A new store is another account's (the phone's switcher), so the views read from the last one are dropped.
 */
export function keepCaptainViews(store: CaptainViewStore | null): void {
  if (store !== captainStore) {
    captainViews.clear();
    captainReads.clear();
    captainReadAt.clear();
    markedRead.clear();
  }
  captainStore = store;
  keepCaptainSends(store);
}

/**
 * Keeps messages still on their way in `store`, which must outlive a relaunch (the phone's documents folder, the Mac's localStorage).
 * What was read from an earlier store stays with it, so a message never goes out on another account.
 */
export function keepCaptainSends(store: CaptainViewStore | null): void {
  if (store !== sendStore) {
    captainSends.clear();
    sendParts.clear();
    captainWritten.clear();
    heldCanvas = null;
  }
  sendStore = store;
}

/** The last view this app showed of a Captain, from memory or the app's store; null if it has none. */
export function cachedCaptainView(id: string): CaptainView | null {
  const held = captainViews.get(id);
  if (held || !captainStore) return held ?? null;
  try {
    const raw = captainStore.read(id);
    const view = raw ? (JSON.parse(raw) as CaptainView) : null;
    if (!view?.captain || !Array.isArray(view.messages)) return null;
    captainViews.set(id, view);
    return view;
  } catch {
    return null;
  }
}

function rememberCaptainView(id: string, view: CaptainView): void {
  captainReadAt.set(id, Date.now());
  const held = cachedCaptainView(id);
  if (held && !newerView(held, view)) return;
  captainViews.set(id, view);
  if (!captainStore) return;
  const json = JSON.stringify(view);
  if (captainWritten.get(id) === json) return;
  try {
    captainStore.write(id, json);
    captainWritten.set(id, json);
  } catch {}
}

function readCaptainView(source: IntegrationsSource, id: string, sent?: Landing): Promise<CaptainView> {
  if (sent) return source.captain(id, { text: sent.text, before: sent.before, key: sent.key }).then((view) => (rememberCaptainView(id, view), view));
  let read = captainReads.get(id);
  if (!read) {
    read = source.captain(id).then((view) => (rememberCaptainView(id, view), view)).finally(() => captainReads.delete(id));
    captainReads.set(id, read);
  }
  return read;
}

/** Starts reading a Captain's view before its chat opens (a row's press-in), so the chat shows it sooner. */
export function prefetchCaptain(source: IntegrationsSource | null, id: string): void {
  if (source && Date.now() - (captainReadAt.get(id) ?? 0) > PREFETCH_FRESH) void readCaptainView(source, id).then((view) => settleCaptainSends(id, view.messages), () => undefined);
}

/** Where clicking an In flight row goes: a chat Kepler draws and the message in it to show (null for its newest), or a page in Capy. */
export type FlightTarget = { chat: string; message: string | null } | { url: string };

/**
 * Resolves a row's FlightSeek: an agent chat opens on its newest message; a Captain's row on its latest message in the
 * Captain's chat (flightMessage), from the view read in the last PREFETCH_FRESH (a hover reads it ahead) or a read
 * now, else the last one this app has; with none about it, its fallback page in Capy.
 */
export async function flightTarget(source: IntegrationsSource | null, seek: FlightSeek): Promise<FlightTarget> {
  if (seek.kind === 'web') return { url: seek.url };
  if (seek.kind === 'chat') return { chat: seek.chat, message: null };
  const id = seek.captainId, fresh = Date.now() - (captainReadAt.get(id) ?? 0) <= PREFETCH_FRESH;
  const view = (fresh && cachedCaptainView(id)) || (source ? await readCaptainView(source, id).then((v) => (settleCaptainSends(id, v.messages), v), () => cachedCaptainView(id)) : cachedCaptainView(id));
  const m = view ? flightMessage(seek, view.messages) : null;
  return m ? { chat: `capy:${id}`, message: m.id } : { url: seek.fallback };
}

/* ---------- messages to a Captain until its transcript shows them ---------- */

/**
 * Your messages to each Captain that its transcript doesn't show yet, kept here rather than in the chat, so a send
 * keeps going, and stays drawn with its line, after you leave the chat and come back. Each is also kept in the app's
 * store with what it needs to go again, so quitting Kepler, a crash or iOS ending it never loses one: the next launch
 * sends what hadn't gone (resumeCaptainSends).
 */
const captainSends = new Map<string, readonly PendingCaptainSend[]>();
/**
 * What a send that hasn't gone yet needs to go again: the Capy files, the uploads Edit puts back in the box, and the
 * model it was sent on (the new agents panel's picker), so a resend after a relaunch keeps it.
 */
type SendParts = { files: CaptainFile[]; ups: Upload[]; model?: ModelChoice };
const sendParts = new Map<string, SendParts>();
type StoredSend = PendingCaptainSend & { parts?: SendParts };
/** Sends this app is delivering now, so Retry, a resume and the chat never send one twice at once. */
const delivering = new Set<string>();
const sendListeners = new Set<() => void>();
const noSends: readonly PendingCaptainSend[] = [];
/** A sent message the transcript never shows (Capy rewrote it, or lost it) stops being drawn this long after it went. */
export const CAPTAIN_SEND_KEPT_MS = 30 * 60_000;
/** How many tries a send whose outcome wasn't known gets (each after the transcript didn't show it) before it fails. */
const SEND_TRIES = 3;
const sendsFile = (id: string) => `${id}.sends`;
/** The Captains with a send that hasn't gone, so a launch knows which to resume without reading every Captain. */
const OUTBOX_FILE = 'outbox.sends';

function storeWrite(file: string, json: string): void {
  if (!sendStore || captainWritten.get(file) === json) return;
  try {
    sendStore.write(file, json);
    captainWritten.set(file, json);
  } catch {}
}

function storeRead<T>(file: string, check: (value: unknown) => value is T): T | null {
  try {
    const raw = sendStore?.read(file);
    const value: unknown = raw ? JSON.parse(raw) : null;
    return check(value) ? value : null;
  } catch {
    return null;
  }
}

const isList = (value: unknown): value is unknown[] => Array.isArray(value);
const outboxIds = (): string[] => (storeRead(OUTBOX_FILE, isList) ?? []).filter((x): x is string => typeof x === 'string');

/** Your messages to a Captain that aren't in its transcript yet, oldest first. */
export function captainSendsOf(id: string): readonly PendingCaptainSend[] {
  const held = captainSends.get(id);
  if (held) return held;
  const stored = (storeRead(sendsFile(id), isList) ?? [])
    .filter((p): p is StoredSend => !!p && typeof (p as StoredSend).key === 'string' && typeof (p as StoredSend).text === 'string' && Array.isArray((p as StoredSend).before))
    .map(({ parts, ...p }): PendingCaptainSend => {
      if (!p.sent) sendParts.set(p.key, { files: parts?.files ?? [], ups: parts?.ups ?? [], ...(parts?.model ? { model: parts.model } : {}) });
      // A preview the last run made in memory (the Mac's blob: URLs) is gone; the file's name still shows.
      return p.files?.some((f) => f.preview?.startsWith('blob:')) ? { ...p, files: p.files.map(({ preview, ...f }) => (preview?.startsWith('blob:') ? f : { ...f, preview })) } : p;
    });
  const list = stored.length ? stored : noSends;
  captainSends.set(id, list);
  return list;
}

function setCaptainSends(id: string, next: (list: readonly PendingCaptainSend[]) => readonly PendingCaptainSend[]): void {
  const cur = captainSendsOf(id), list = next(cur);
  if (list === cur) return;
  captainSends.set(id, list);
  sendListeners.forEach((l) => l());
  storeWrite(sendsFile(id), JSON.stringify(list.map((p): StoredSend => (p.sent ? p : { ...p, parts: sendParts.get(p.key) }))));
  const ids = outboxIds(), unsent = list.some((p) => !p.sent);
  if (ids.includes(id) !== unsent) storeWrite(OUTBOX_FILE, JSON.stringify(unsent ? [...ids, id] : ids.filter((x) => x !== id)));
}

const patchSend = (id: string, key: string, patch: Partial<PendingCaptainSend>) => setCaptainSends(id, (list) => list.map((p) => (p.key === key ? { ...p, ...patch } : p)));

/**
 * Drops messages the transcript now shows: any of yours under its key, whatever the chat drew for it (a send that
 * failed while offline and landed anyway never stays as "Not sent"), and sent ones it shows by text or that went
 * longer ago than CAPTAIN_SEND_KEPT_MS.
 */
export function settleCaptainSends(id: string, messages: readonly CaptainMessage[], now = Date.now()): void {
  const shown = new Set(messages.flatMap((m) => (m.mine && m.key ? [m.key] : [])));
  setCaptainSends(id, (list) => {
    const keep = list.filter((p) => !shown.has(p.key) && (!p.sent || (now - p.at < CAPTAIN_SEND_KEPT_MS && !sendLanded(p, messages))));
    if (keep.length === list.length) return list;
    for (const p of list) if (!keep.includes(p)) sendParts.delete(p.key);
    return keep;
  });
}

const subscribeSends = (l: () => void) => {
  sendListeners.add(l);
  return () => void sendListeners.delete(l);
};

/** A Captain's messages on their way, for its chat to draw under the transcript; it settles them against the last view on opening. */
export function useCaptainSends(id: string): readonly PendingCaptainSend[] {
  const read = useCallback(() => captainSendsOf(id), [id]);
  useEffect(() => settleCaptainSends(id, cachedCaptainView(id)?.messages ?? []), [id]);
  return useSyncExternalStore(subscribeSends, read, read);
}

/** What the app does when a send settles (a haptic, rereading the Captains list). It can run after the chat has closed. */
export interface CaptainSendOutcome { sent?: () => void; failed?: () => void }

/** Draws a message under the Captain's transcript and sends it. */
export function sendToCaptain(source: IntegrationsSource, id: string, p: PendingCaptainSend, parts: SendParts, outcome: CaptainSendOutcome = {}): Promise<void> {
  sendParts.set(p.key, parts);
  setCaptainSends(id, (list) => [...list, p]);
  return deliverToCaptain(source, id, p.key, outcome);
}

/**
 * Resolves once the source's connection is up: at once when it is (or the source can't tell), else after \`waiting\` runs.
 * Meanwhile the client tries to reconnect every second or so, so the send goes as soon as the connection is back.
 */
function whenConnected(source: IntegrationsSource, waiting: () => void): Promise<void> {
  const c = source.connection;
  if (!c || c.up()) return Promise.resolve();
  waiting();
  const release = c.hold?.();
  return new Promise((resolve) => {
    const off = c.subscribe(() => {
      if (!c.up()) return;
      off();
      release?.();
      resolve();
    });
  });
}

/** Whether the Captain's transcript already shows a send under its key; a read that shows it settles it off the chat. */
async function landedAlready(source: IntegrationsSource, id: string, key: string): Promise<boolean> {
  try {
    const view = await readCaptainView(source, id);
    settleCaptainSends(id, view.messages);
    return view.messages.some((m) => m.mine && m.key === key);
  } catch {
    return false;
  }
}

/**
 * Sends a drawn message, or sends it again. While the connection is down it waits on this device ("Waiting for
 * connection…") instead of timing out, and goes by itself once it's back. A send that already went out once goes again
 * only after a read of the transcript doesn't show its key, so a lost reply, a relaunch or Retry never makes a second
 * copy, whether or not Capy dedupes the key. A failure stays under the message with Retry.
 */
export async function deliverToCaptain(source: IntegrationsSource, id: string, key: string, outcome: CaptainSendOutcome = {}): Promise<void> {
  const unsent = () => captainSendsOf(id).find((x) => x.key === key && !x.sent);
  if (!unsent() || delivering.has(key)) return;
  delivering.add(key);
  patchSend(id, key, { failed: undefined });
  try {
    for (let i = 1; ; i++) {
      if (source.connection && !source.connection.up()) await whenConnected(source, () => patchSend(id, key, { waiting: true }));
      const p = unsent();
      if (!p) return;
      if (p.waiting) patchSend(id, key, { waiting: undefined });
      if (p.tried && (await landedAlready(source, id, key))) return void outcome.sent?.();
      if (!unsent()) return;
      patchSend(id, key, { tried: true });
      try {
        const parts = sendParts.get(key);
        await source.sendCaptain(id, p.text, key, parts?.files ?? [], ...(parts?.model ? [parts.model] : []));
        sendParts.delete(key);
        patchSend(id, key, { sent: true, at: Date.now() });
        outcome.sent?.();
        return;
      } catch (e) {
        if (sendUnconfirmed(e) && i < SEND_TRIES) continue;
        patchSend(id, key, { failed: sendUnconfirmed(e) ? UNCONFIRMED_SEND : integrationError(e) });
        outcome.failed?.();
        return;
      }
    }
  } finally {
    delivering.delete(key);
  }
}

/**
 * Sends every message an earlier run of the app left unsent (it quit, crashed or iOS ended it), each under its own
 * key and, if it had gone out once, only after the transcript is checked for it. Failed ones stay with Retry.
 */
export function resumeCaptainSends(source: IntegrationsSource, outcome: CaptainSendOutcome = {}): void {
  for (const id of outboxIds()) for (const p of captainSendsOf(id)) if (!p.sent && !p.failed) void deliverToCaptain(source, id, p.key, outcome);
}

/** Takes a failed message back off the chat, with its uploads, to put in the box; null if it's gone. */
export function takeBackCaptainSend(id: string, key: string): { text: string; ups: Upload[] } | null {
  const p = captainSendsOf(id).find((x) => x.key === key);
  if (!p) return null;
  const parts = sendParts.get(key);
  sendParts.delete(key);
  setCaptainSends(id, (list) => list.filter((x) => x.key !== key));
  return { text: p.text, ups: parts?.ups ?? [] };
}

/* ---------- agent replies until the server has saved them ---------- */

/**
 * An agent reply this device sent that the server hasn't confirmed saving. Convex keeps a mutation it hasn't sent only
 * in memory, so a reply sent offline would go with the app if it quit or iOS ended it; this copy is on disk.
 */
interface HeldCanvas { requestId: string; itemId: string; canvasId: string; chatId: string; text: string; files?: CanvasSendFile[]; at: number }
const CANVAS_FILE = `${CANVAS}.sends`;
let heldCanvas: readonly HeldCanvas[] | null = null;
const canvasListeners = new Set<() => void>();
/** Replies this run has sent whose save hasn't answered, so a resume never sends one of them again. */
const canvasGoing = new Set<string>();
const isHeld = (h: unknown): h is HeldCanvas => !!h && typeof (h as HeldCanvas).requestId === 'string' && typeof (h as HeldCanvas).itemId === 'string' && typeof (h as HeldCanvas).text === 'string';
const heldCanvasOf = (): readonly HeldCanvas[] => (heldCanvas ??= (storeRead(CANVAS_FILE, isList) ?? []).filter(isHeld));
function setHeldCanvas(next: readonly HeldCanvas[]): void {
  heldCanvas = next;
  canvasListeners.forEach((l) => l());
  storeWrite(CANVAS_FILE, JSON.stringify(next));
}
const subscribeCanvas = (l: () => void) => {
  canvasListeners.add(l);
  return () => void canvasListeners.delete(l);
};

/**
 * Sends an agent reply (inbox:sendCanvas) and keeps it on this device until the server has saved it, so quitting Kepler
 * or iOS ending it while the reply waits for a connection doesn't lose it: the next launch sends it again under the same
 * requestId (resumeCanvasSends). Rejects when the server refuses it, for the box to take the text back.
 */
export function sendCanvasFrom(source: IntegrationsSource, item: { _id: string; [CANVAS]?: ChatRef }, text: string, requestId: string, files?: CanvasSendFile[]): Promise<null> {
  if (item[CANVAS] && !heldCanvasOf().some((h) => h.requestId === requestId)) setHeldCanvas([...heldCanvasOf(), { requestId, itemId: item._id, canvasId: item[CANVAS].canvasId, chatId: item[CANVAS].chatId, text: text.trim(), ...(files?.length ? { files } : {}), at: Date.now() }]);
  canvasGoing.add(requestId);
  return source.sendCanvas(item._id, text, requestId, files).finally(() => {
    canvasGoing.delete(requestId);
    setHeldCanvas(heldCanvasOf().filter((h) => h.requestId !== requestId));
  });
}

/**
 * Sends again the agent replies an earlier run left unsaved, each under its own requestId, once this run can see the
 * server's outbox and chats. One either of them already holds is only dropped here, so a reply never goes twice.
 */
export function resumeCanvasSends(source: IntegrationsSource, rows: readonly CanvasSend[], turns: readonly InboxItem[]): void {
  const known = new Set([...rows.map((r) => r.requestId), ...turns.flatMap((t) => (t.comments ?? []).flatMap((c) => (c.requestId ? [c.requestId] : [])))]);
  const held = heldCanvasOf(), left = held.filter((h) => !known.has(h.requestId));
  if (left.length !== held.length) setHeldCanvas(left);
  for (const h of left) if (!canvasGoing.has(h.requestId)) void sendCanvasFrom(source, { _id: h.itemId, [CANVAS]: { canvasId: h.canvasId, chatId: h.chatId } }, h.text, h.requestId, h.files).catch(() => undefined);
}

/**
 * Sends what an earlier run of the app left unsent: Captain messages at once (each waits for the connection itself),
 * and agent replies once the server's outbox and chats have loaded, so the ones the server already has aren't sent
 * again. Mount once, at the app's root.
 */
export function useResumeSendsFrom(source: IntegrationsSource | null): void {
  const [canvasLeft] = useState(() => heldCanvasOf().length > 0);
  const [resumed, setResumed] = useState<IntegrationsSource | null>(null);
  const need = canvasLeft && !!source && resumed !== source;
  const rows = useWatch<CanvasSend[]>(need ? source : null, 'inbox:canvasOutbox', {}).value;
  const turns = useWatch<InboxItem[]>(need ? source : null, 'agents:list', {}).value;
  useEffect(() => {
    if (source) resumeCaptainSends(source, { sent: () => void refreshCaptains(source) });
  }, [source]);
  useEffect(() => {
    if (!need || !rows || !turns) return;
    setResumed(source);
    resumeCanvasSends(source, rows, turns);
  }, [need, rows, turns]);
}

const seededCaptain = (id: string): CaptainState => ({ ...blankCaptain(id), view: cachedCaptainView(id) });

/**
 * One Captain's view: the last one this app showed (cachedCaptainView) until the first read lands, else null.
 * Polled (captainPollMs) only while `onScreen` and the app is visible.
 * `landing` is your newest sent message not in the transcript yet; one call waits on the server for it to show.
 * `earlier` is what `loadEarlier` brought back when you scrolled to the top, oldest first: draw it before
 * view.messages. `more` says there's older history still to load.
 */
/** How long a Captain stays open before it's marked read, so passing through on the way to another costs nothing. */
export const CAPTAIN_READ_MS = 300;
/** The newest message each Captain was marked read at, so an open never marks the same messages twice. */
const markedRead = new Map<string, string>();

/**
 * Marks a Captain opened (capy:read: read in Capy, and its open asks seen so they leave the counters) once it has stayed
 * open CAPTAIN_READ_MS with its messages on screen (`newest`), and only while it shows something unread or counts as
 * waiting on you (`due`): a Captain with nothing new costs no call, and one is marked again only after a newer message.
 */
export function useMarkCaptainRead(source: IntegrationsSource | null, id: string, due: boolean, newest: string | undefined, onRead: () => void): void {
  const done = useRef(onRead);
  useEffect(() => {
    done.current = onRead;
  });
  useEffect(() => {
    if (!source || !due || !newest || markedRead.get(id) === newest) return;
    const t = setTimeout(() => {
      markedRead.set(id, newest);
      void source.readCaptain(id).then(() => done.current(), () => markedRead.delete(id));
    }, CAPTAIN_READ_MS);
    return () => clearTimeout(t);
  }, [source, id, due, newest]);
}

export function useCaptainFrom(source: IntegrationsSource | null, id: string, onScreen = true, landing: PendingCaptainSend | null = null): { view: CaptainView | null; error: string | null; refresh: () => Promise<void>; earlier: CaptainMessage[]; more: boolean; loadingEarlier: boolean; loadEarlier: () => void } {
  const [state, setState] = useState<CaptainState>(() => seededCaptain(id));
  /** The Captain on screen now: an answer that comes back for one you've since left is dropped. */
  const shown = useRef(id);
  useEffect(() => {
    shown.current = id;
  }, [id]);
  const load = useMemo(() => async (sent?: Landing) => {
    if (!source) return;
    try {
      const view = await readCaptainView(source, id, sent);
      settleCaptainSends(id, view.messages);
      if (shown.current !== id) return;
      setState((s) => (s.id !== id ? { ...blankCaptain(id), view } : !newerView(s.view, view) ? s : { ...s, view, error: null, earlier: keepEarlier(s.earlier, s.view?.messages ?? [], view.messages) }));
    } catch (e) {
      if (shown.current !== id) return;
      setState((s) => (s.id !== id ? { ...seededCaptain(id), error: integrationError(e) } : { ...s, error: integrationError(e) }));
    }
  }, [source, id]);
  const mine = state.id === id ? state : seededCaptain(id);
  const before = mine.earlier.length ? mine.before : mine.view?.before;
  const busy = useRef(false);
  const loadEarlier = () => {
    if (!source || !before || busy.current) return;
    busy.current = true;
    setState((s) => (s.id === id ? { ...s, loading: true } : s));
    void source.captainEarlier(id, before).then(
      (r) => {
        busy.current = false;
        setState((s) => {
          if (s.id !== id) return s;
          const have = new Set([...s.earlier, ...(s.view?.messages ?? [])].map((m) => m.id));
          return { ...s, loading: false, earlier: [...r.messages.filter((m) => !have.has(m.id)), ...s.earlier], before: r.before };
        });
      },
      (e) => {
        busy.current = false;
        setState((s) => (s.id === id ? { ...s, loading: false, error: integrationError(e) } : s));
      },
    );
  };
  const working = mine.view?.captain.status === 'working';
  const visible = useAppVisible();
  const every = captainPollMs(onScreen && visible, working);
  /** A send's landing read waits on the server for up to 45 s; the poll sits out meanwhile instead of reading beside it. */
  const landingRead = useRef(false);
  useEffect(() => {
    if (every === null) return;
    const first = captainReads.has(id) ? (void load(), undefined) : setTimeout(() => void load(), CAPTAIN_SETTLE_MS);
    const t = setInterval(() => landingRead.current || void load(), every);
    return () => {
      clearTimeout(first);
      clearInterval(t);
    };
  }, [load, every]);
  useEffect(() => {
    if (!landing) return;
    landingRead.current = true;
    void load(landing).finally(() => (landingRead.current = false));
  }, [load, landing?.key]);
  return { view: mine.view, error: mine.error, refresh: () => load(), earlier: mine.earlier, more: !!before, loadingEarlier: mine.loading, loadEarlier };
}

/** Just the unread count, for the sidebar badge. Zero until the backend answers. */
export function useInboxUnreadFrom(source: IntegrationsSource | null): number {
  return useWatch<number>(source, 'inbox:unreadCount', {}).value ?? 0;
}

/**
 * Enabled-calendar events overlapping [from, to] (YYYY-MM-DD, inclusive). The query asks for a day either side
 * so an event the server filed under a neighbouring UTC day still shows; place events with eventsForDay/allDayForDay.
 */
export function useCalendarEventsFrom(source: IntegrationsSource | null, from: string, to: string): { events: ExternalEvent[]; ready: boolean; error: string | null } {
  const { value, error } = useWatch<ExternalEvent[]>(source, 'events:range', { from: dkey(addDays(fromKey(from), -1)), to: dkey(addDays(fromKey(to), 1)) });
  const pending = useSyncExternalStore(subscribePending, getPending);
  const events = useMemo(() => {
    const list = withPending(value ?? none, pending);
    for (const e of list) seen.set(e._id, e);
    return list;
  }, [value, pending]);
  return { events, ready: value !== undefined, error };
}

/**
 * One Google event's guests, organizer and notes while `id` is set: undefined while it loads, null when it has none.
 * Read from Convex only, never from Google.
 */
export function useEventDetailsFrom(source: IntegrationsSource | null, id: string | null): EventDetails | null | undefined {
  return useWatch<EventDetails | null>(id ? source : null, 'events:details', { id: id ?? '' }).value;
}

/* ---------- edits on screen before Google has them ---------- */

/** What the screen shows for one event until its write lands: a patch, hidden, or (for creates and undone deletes) the whole event. */
export type PendingEdit = { seq: number; patch?: Partial<ExternalEvent>; gone?: boolean; add?: ExternalEvent; realId?: string };

let pendingEdits: ReadonlyMap<string, PendingEdit> = new Map();
const pendingListeners = new Set<() => void>();
let pendingSeq = 0;
export const getPending = (): ReadonlyMap<string, PendingEdit> => pendingEdits;
function subscribePending(l: () => void): () => void {
  pendingListeners.add(l);
  return () => pendingListeners.delete(l);
}

/** Sets the pending edit for an event and returns its sequence number, for clearPending. */
export function setPending(id: string, edit: Omit<PendingEdit, 'seq'>): number {
  const seq = ++pendingSeq;
  pendingEdits = new Map(pendingEdits).set(id, { ...edit, seq });
  pendingListeners.forEach((l) => l());
  return seq;
}

/** Drops the pending edit, unless a newer one for the same event has replaced it. */
export function clearPending(id: string, seq?: number, patch?: Partial<PendingEdit>): void {
  const cur = pendingEdits.get(id);
  if (!cur || (seq !== undefined && cur.seq !== seq)) return;
  const next = new Map(pendingEdits);
  if (patch) next.set(id, { ...cur, ...patch });
  else next.delete(id);
  pendingEdits = next;
  pendingListeners.forEach((l) => l());
}

/** Server events with the pending edits applied. */
export function withPending(events: readonly ExternalEvent[], pending: ReadonlyMap<string, PendingEdit>): ExternalEvent[] {
  if (!pending.size) return events as ExternalEvent[];
  const ids = new Set(events.map((e) => e._id));
  const out = events.flatMap((e) => {
    const p = pending.get(e._id);
    if (p?.gone) return [];
    return [p?.patch ? { ...e, ...p.patch } : e];
  });
  for (const [id, p] of pending) if (p.add && !p.gone && !ids.has(id) && !(p.realId && ids.has(p.realId))) out.push({ ...p.add, ...p.patch });
  return out.sort((a, b) => a.start - b.start);
}

const seen = perAccount(new Map<string, ExternalEvent>());
/** The latest copy of an event any calendar view has shown. */
export const findEvent = (id: string): ExternalEvent | undefined => seen.get(id);

/* ---------- helpers ---------- */

/** How long ago, in whole minutes, hours or days under a week; null for anything older. */
function age(ms: number, now: number): string | null {
  const s = Math.max(0, now - ms) / 1000;
  if (s < 3600) return t('time.ageM', { n: Math.floor(s / 60) });
  if (s < 86400) return t('time.ageH', { n: Math.floor(s / 3600) });
  if (s < 7 * 86400) return t('time.ageD', { n: Math.floor(s / 86400) });
  return null;
}
const fresh = (ms: number, now: number): boolean => now - ms < 60_000;
const sameYear = (ms: number, now: number): boolean => new Date(ms).getFullYear() === new Date(now).getFullYear();

/** Compact age: "now", "5m", "3h", "2d", "Oct 2", "Oct 2, 2025". */
export function relativeTime(ms: number, now: number): string {
  if (fresh(ms, now)) return t('time.now');
  return age(ms, now) ?? (sameYear(ms, now) ? monthDay(new Date(ms)) : monthDayYear(new Date(ms)));
}

/** relativeTime for the Agents list's fixed time column: an earlier year shows as the year alone ("2025"), so no label is wider than "May 30". */
export function listAge(ms: number, now: number): string {
  return fresh(ms, now) || age(ms, now) || sameYear(ms, now) ? relativeTime(ms, now) : String(new Date(ms).getFullYear());
}

/** "just now", "5m ago", "3h ago", "2d ago", "Oct 2". */
export function ago(ms: number, now: number): string {
  if (fresh(ms, now)) return t('time.justNow');
  const a = age(ms, now);
  return a ? t('time.ago', { age: a }) : relativeTime(ms, now);
}

const minutesInto = (ms: number, day: Date): number => Math.round((ms - day.getTime()) / 60000);

/** "10 AM – 11 AM", or "All day". */
export function eventTime(e: Pick<ExternalEvent, 'start' | 'end' | 'allDay'>): string {
  if (e.allDay) return t('calendar.allDay');
  const s = new Date(e.start), en = new Date(e.end);
  const sm = s.getHours() * 60 + s.getMinutes(), em = en.getHours() * 60 + en.getMinutes();
  return `${blockTime(sm)} – ${blockTime(em)}`;
}

/** The title Convex stores for an event that has none. */
export const NO_TITLE = '(No title)';

/** An event's title as shown, with the stored "(No title)" (or none) in the language in use. */
export const eventTitle = (title: string | undefined): string => (!title || title === NO_TITLE ? t('calendar.noTitle') : title);

/** "Wed, Oct 15", or "Wed, Oct 15 – Fri, Oct 17" for events that span days. */
export function eventDate(e: Pick<ExternalEvent, 'start' | 'end' | 'allDay' | 'day' | 'endDay'>): string {
  const label = weekdayMonthDay;
  const first = e.allDay ? fromKey(e.day) : new Date(e.start);
  const last = e.allDay ? fromKey(e.endDay > e.day ? e.endDay : e.day) : new Date(Math.max(e.start, e.end - 1));
  return dkey(first) === dkey(last) ? label(first) : `${label(first)} – ${label(last)}`;
}

export interface DayEvent { b: ExternalEvent; start: number; end: number }

/** Timed events that overlap the local day, as minutes from its midnight (clamped to the day), ready for layoutDay. */
export function eventsForDay(events: readonly ExternalEvent[], day: string): DayEvent[] {
  const d0 = fromKey(day), d1 = addDays(d0, 1);
  return events
    .filter((e) => !e.allDay && e.start < d1.getTime() && e.end > d0.getTime())
    .map((e) => ({ b: e, start: Math.max(0, minutesInto(e.start, d0)), end: Math.min(1440, Math.max(minutesInto(e.end, d0), minutesInto(e.start, d0) + 15)) }))
    .sort(byStartThenLongest);
}

/** All-day events covering the day; `endDay` is the last day the event covers (inclusive). */
export function allDayForDay(events: readonly ExternalEvent[], day: string): ExternalEvent[] {
  return events.filter((e) => e.allDay && day >= e.day && day <= (e.endDay > e.day ? e.endDay : e.day));
}

/** Which source the Inbox shows: every one, or Slack, Asana or the agent alone. */
export type InboxFilter = 'all' | Provider;
/**
 * The Inbox's tabs, after ClickUp's Inbox: Primary (everything not archived or in Later, unread in bold, or
 * unread and pinned alone with `unreadOnly`), Later (snoozed until a time, soonest first) and Archived (from inbox:archived).
 */
export type InboxView = 'primary' | 'later' | 'archived';

/** Whether an item is in Later now; one whose time has come counts as back in the Inbox before the server catches up. */
export const snoozed = (item: Pick<InboxItem, 'snoozedUntil'>, now = Date.now()): boolean => !!item.snoozedUntil && item.snoozedUntil > now;

/** Whether an item's title is just the start of its message (Slack's are), so the detail shows the message alone. */
export const titleRepeatsBody = (item: Pick<InboxItem, 'title' | 'body'>): boolean => !!item.body && item.body.replace(/\s+/g, ' ').startsWith(item.title.replace(/…$/, '').replace(/\s+/g, ' ').trim());

/** An Asana due date ("2026-10-20") or time (ISO) as "Due Oct 20" / "Due Oct 20, 3:00 PM", and whether it has passed. */
export function dueLabel(due: string, now = Date.now()): { text: string; late: boolean } {
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(due);
  const d = dateOnly ? new Date(`${due}T00:00:00`) : new Date(due);
  const end = dateOnly ? new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime() : d.getTime();
  const date = formatDate(d, { month: 'short', day: 'numeric', ...(d.getFullYear() !== new Date(now).getFullYear() ? { year: 'numeric' } : {}), ...(dateOnly ? {} : { hour: 'numeric', minute: '2-digit', ...hourOpt() }) });
  return { text: t('inbox.due', { date }), late: end <= now };
}

/** Whether a Slack item is a reply inside a thread (its permalink carries the thread's ts). */
export { inThread } from './inboxNotice';

/** The Slack message ts an item is about (its id ends "<channel>:<ts>", or "<channel>:<ts>:reactions" for reactions to it). */
export const slackTs = (item: Pick<InboxItem, 'externalId'>): string => item.externalId.replace(/:reactions$/, '').split(':').pop() ?? '';

/** A model's task draft; `aiDraft` is set when a Claude model wrote it. */
export interface AiDraft { title: string; notes: string; due?: string; subtasks?: string[]; aiDraft?: 'claude' }

/** A task drafted from an inbox item, one message in its conversation, or text in a document, for the user to confirm or edit. */
export interface TaskDraft { title: string; notes: string; link: string; due?: string; subtasks?: string[]; aiDraft?: 'claude' }
export function taskDraft(item: Pick<InboxItem, 'title' | 'body' | 'author' | 'context' | 'url' | 'provider'>, message?: Pick<ThreadMessage, 'text' | 'author' | 'url'>): TaskDraft {
  const text = (message?.text ?? item.body).trim();
  const firstLine = text.split('\n').find((l) => l.trim())?.trim() ?? '';
  const clean = firstLine.replace(/^(?:@\S+\s+)+/, '').replace(/\s+/g, ' ');
  const title = item.provider === 'asana' && !message ? item.title : clean.length > 90 ? `${clean.slice(0, 87).replace(/\s+\S*$/, '')}…` : clean || item.title;
  const who = message?.author ?? item.author;
  return { title, notes: `${text}\n\n— ${who}${item.context ? ` in ${item.context}` : ''}`, link: message?.url ?? item.url };
}

/** The model's short take on the task, signed with who asked and where; the plain draft when no model answers. */
export function aiTaskDraft(source: Pick<IntegrationsSource, 'draftTask'>, item: Pick<InboxItem, '_id' | 'title' | 'body' | 'author' | 'context' | 'url' | 'provider'>, message?: Pick<ThreadMessage, 'ts' | 'text' | 'author' | 'url'>): Promise<TaskDraft> {
  const plain = taskDraft(item, message);
  const sign = `— ${message?.author ?? item.author}${item.context ? ` in ${item.context}` : ''}`;
  return source.draftTask(item._id, message?.ts).then(
    (ai) => (ai ? { title: ai.title, notes: ai.notes ? `${ai.notes}\n\n${sign}` : sign, link: plain.link, ...(ai.due ? { due: ai.due } : {}), ...(ai.subtasks?.length ? { subtasks: ai.subtasks } : {}), ...(ai.aiDraft ? { aiDraft: ai.aiDraft } : {}) } : plain),
    () => plain,
  );
}

/** A task from text selected in a document: its first line as the title, and the whole text as notes when there's more to it. */
export function textTaskDraft(text: string): TaskDraft {
  const value = text.trim();
  const first = (value.split('\n').find((l) => l.trim()) ?? '').trim().replace(/\s+/g, ' ');
  const title = first.length > 90 ? `${first.slice(0, 87).replace(/\s+\S*$/, '')}…` : first;
  return { title, notes: title === value ? '' : value, link: '' };
}

/** The model's take on selected document text; the plain draft when no model answers. */
export function aiTextDraft(source: Pick<IntegrationsSource, 'draftFromText'> | null, text: string, docTitle: string): Promise<TaskDraft> {
  const plain = textTaskDraft(text);
  if (!source) return Promise.resolve(plain);
  return source.draftFromText(text, docTitle).then(
    (ai) => (ai ? { title: ai.title, notes: ai.notes, link: '', ...(ai.due ? { due: ai.due } : {}), ...(ai.subtasks?.length ? { subtasks: ai.subtasks } : {}), ...(ai.aiDraft ? { aiDraft: ai.aiDraft } : {}) } : plain),
    () => plain,
  );
}

/** A task from one message in an agent or Captain chat: the model's take on its text, signed with who said it and linked to the chat. */
export function chatTaskDraft(source: Pick<IntegrationsSource, 'draftFromText'> | null, message: { text: string; author: string }, chat: { title: string; url: string }): Promise<TaskDraft> {
  const sign = `— ${message.author} in ${chat.title}`;
  return aiTextDraft(source, message.text, chat.title).then((d) => ({ ...d, notes: d.notes ? `${d.notes}\n\n${sign}` : sign, link: chat.url }));
}

/** Thread messages after this ts that aren't yours are new: the last one seen, else everything after the item's own message. */
export const threadBaseline = (item: Pick<InboxItem, 'externalId' | 'threadSeen'>): string => item.threadSeen ?? slackTs(item);
export const isNewInThread = (m: ThreadMessage, baseline: string): boolean => !m.mine && Number(m.ts) > Number(baseline);

/**
 * Where the phone thread scroller should sit so the newest message stays in view.
 * iOS applies the navigation-bar inset as contentInset, and the resting offset is -inset, not 0. A short
 * thread (content shorter than the viewport) must stay there: scrolling to 0 parks the replies under the
 * transparent header and leaves the parent message, which the screen also draws above the thread, as the
 * only thing on screen. A long thread scrolls to its end, still clear of the header.
 */
export function threadScrollY(content: number, view: number, inset: number): number {
  if (content + inset <= view) return -inset || 0;
  return Math.max(content - view, -inset);
}

/**
 * Splits text into plain runs and @mentions: "@Name" for any of `names` (longest first) and, when `loose`
 * (Slack, where every "@word" is a resolved mention), any single-word "@handle".
 */
/** The grey line under an inbox row's title: where it happened, and for Asana activity, what happened. */
export function rowContext(item: Pick<InboxItem, 'provider' | 'kind' | 'context' | 'latest'>): string {
  if (item.provider === CANVAS) return item.context;
  const where = item.context;
  if (item.latest) return t('inbox.ctx.reply', { where });
  if (item.kind === 'completed') return t('inbox.ctx.completed', { where });
  if (item.kind === 'comment' && item.provider === 'asana') return t('inbox.ctx.comment', { where });
  if (item.kind === 'reaction') return t(item.provider === 'asana' ? 'inbox.ctx.liked' : 'inbox.ctx.reaction', { where });
  return item.context;
}

/** Splits off the "*Sent using* @ChatGPT" line Slack apps append, which Slack shows as a small footer under the message. */
export function sentVia(text: string): { text: string; via?: string } {
  const m = /\s*\*?_?Sent (?:using|via)_?\*?:?\s+@?([^\n*]{1,40}?)\s*$/i.exec(text);
  return m ? { text: text.slice(0, m.index), via: m[1] } : { text };
}

export function mentionRuns(text: string, names: readonly string[], loose = true): { text: string; mention: boolean }[] {
  const alts = [...new Set(names.filter(Boolean))].sort((a, b) => b.length - a.length).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (loose) alts.push("[A-Za-z0-9\u00C0-\u024F][A-Za-z0-9\u00C0-\u024F._'-]*[A-Za-z0-9\u00C0-\u024F]|[A-Za-z0-9\u00C0-\u024F]");
  if (!alts.length) return [{ text, mention: false }];
  const re = new RegExp(`(^|[\\s(])(@(?:${alts.join('|')}))`, 'g');
  const out: { text: string; mention: boolean }[] = [];
  let at = 0;
  for (const m of text.matchAll(re)) {
    const start = m.index! + m[1].length;
    if (start > at) out.push({ text: text.slice(at, start), mention: false });
    out.push({ text: m[2], mention: true });
    at = start + m[2].length;
  }
  if (at < text.length) out.push({ text: text.slice(at), mention: false });
  return out;
}

/**
 * The Inbox's rows for a filter. Agent rows show only while they need you (agents.ts `inInbox`); `keep` holds
 * the open row in place after it stops needing you, so answering or reading it doesn't yank it away.
 */
/** The Inbox under a filter tab, pinned items first and otherwise in the given (newest first) order. */
export function filterInbox(items: readonly InboxItem[], filter: InboxFilter, keep?: string | null, view: InboxView = 'primary', now = Date.now(), unreadOnly = false): InboxItem[] {
  const from = items.filter((i) => filter === 'all' || i.provider === filter);
  if (view === 'archived') return from;
  if (view === 'later') return from.filter((i) => snoozed(i, now)).sort((a, b) => a.snoozedUntil! - b.snoozedUntil!);
  const shows = (i: InboxItem) => inInbox(i) && !snoozed(i, now) && (!unreadOnly || !i.read || !!i.pinnedAt);
  return from.filter((i) => shows(i) || i._id === keep).sort((a, b) => Number(!!b.pinnedAt) - Number(!!a.pinnedAt));
}

/** Where selection goes when `id` leaves the list: the next item, else the previous one. */
export function neighbor(items: readonly InboxItem[], id: string): string | null {
  const i = items.findIndex((x) => x._id === id);
  if (i < 0) return items[0]?._id ?? null;
  return items[i + 1]?._id ?? items[i - 1]?._id ?? null;
}

/* ---------- Google event edits ---------- */

/** The instant `min` minutes after local midnight on `day` (1440 is the next midnight). */
export function atMinute(day: string, min: number): number {
  const d = fromKey(day);
  d.setMinutes(min);
  return d.getTime();
}

const spanDays = (e: Pick<ExternalEvent, 'day' | 'endDay'>) => Math.round((fromKey(e.endDay).getTime() - fromKey(e.day).getTime()) / 86_400_000);

/** How an event looks once `patch` applies. */
export function eventLook(e: ExternalEvent, patch: EventPatch): Partial<ExternalEvent> {
  const out: Partial<ExternalEvent> = {};
  if (patch.title !== undefined) out.title = patch.title.trim() || '(No title)';
  if (patch.day !== undefined) {
    const first = fromKey(patch.day), last = addDays(first, Math.max(0, spanDays(e)));
    Object.assign(out, { day: patch.day, endDay: dkey(last), start: first.getTime(), end: addDays(last, 1).getTime() });
  } else if (patch.start !== undefined && patch.end !== undefined) {
    Object.assign(out, { start: patch.start, end: patch.end, day: dkey(new Date(patch.start)), endDay: dkey(new Date(Math.max(patch.start, patch.end - 1))) });
  }
  return out;
}

/** The patch that puts an event back the way it was before `patch`. */
export function revertPatch(e: ExternalEvent, patch: EventPatch): EventPatch {
  const back: EventPatch = {};
  if (patch.title !== undefined) back.title = e.title === '(No title)' ? '' : e.title;
  if (patch.day !== undefined) back.day = e.day;
  if (patch.start !== undefined || patch.end !== undefined) Object.assign(back, { start: e.start, end: e.end });
  return back;
}
