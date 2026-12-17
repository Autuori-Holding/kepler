// Inbox: Slack mentions, Asana tasks and mentions, and the agent turns that need you (the rest live in Agents). A list on the left, the item on the right.
import { formatDate, hourOpt } from '../../shared/time';
import { formatNumber, locale, t, type Key } from '../../shared/i18n';
import { useT } from '../../shared/i18n/react';
import { Folded } from './Folded';
import { Markdown } from './Markdown';
import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ImgHTMLAttributes, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactElement, type ReactNode, type SetStateAction } from 'react';
import { createPortal } from 'react-dom';
import { idOf } from '../../shared/types';
import { openQuick, openTaskPanel } from './actions';
import { getModel, pushUndoStep, useModel } from './data';
import { I, useFaceSource } from './icons';
import { dueLabel, filterInbox, inThread, integrationError, isNewInThread, mentionable, mentionRuns, sentVia, neighbor, slackTs, openExternal, aiTaskDraft, threadBaseline, relativeTime, rowContext, titleRepeatsBody, useArchivedFrom, useInbox, useIntegrations, type CanvasAsk, type CanvasMedia, type InboxFilter, type InboxItem, type InboxView, type IntegrationsSource, type Mention, type Person, type Reaction, type ThreadMessage } from './integrationsData';
import { customParts, emojiChar, emojify, pickerSections, searchEmoji } from '../../shared/emoji';
import { previewText, quoteRuns, slackLinkLabels } from '../../shared/markdown';
import { shownRow } from '../../shared/shownRow';
import { ProviderGlyph } from './layers/SettingsIntegrations';
import { layerOpen, setUI, toast, usePaneLive, useUI, type Picker } from './store';
import { inSubmenu, subArrow, useSubmenu } from './layers/Submenu';
import { chatKeyOf, draftKey, readDraft, type ChatSend } from '../../shared/agents';
import { itemLabel } from '../../shared/agent';
import { mergeDraft, takeDraft, useOfferedDraft } from '../../shared/agentClient';
import { reactedWith } from '../../shared/inboxReactions';
import { continueArgs, goneChat, newRequestId } from '../../shared/newChat';
import { myTexts, previewReady, sendCanvasFrom, sentCopies, useCanvasMedia, useCanvasPeaks, useConnectedFrom, type CanvasPreview, type CanvasSend, type Attachment } from '../../shared/integrations';
import { outgoing, sendReply, takeReplyRestore, useReplies, useReplyRestore } from '../../shared/replies';
import { canvasFiles, outboxFiles, outboxUploads, UPLOAD_ACCEPT, UPLOAD_LIMITS, uploadsBlock, type Upload } from '../../shared/uploads';
import { dragsFiles, forgetFile, keepPreview, localFile, sentLocal, UploadChips, useDraftFiles, useUploads, type LocalFile } from './uploads';
import { useDraft, useDraftFocus } from '../../shared/drafts';
import { drafts, draftSync, useKeepCaret } from './drafts';
import { itemMessage, keepPosted, landedTs, rememberMedia, replyAuthor, withPosted, type OutgoingMessage } from '../../shared/outbox';
import { SendLine } from './SendLine';
import { Offline, useLoadState } from './Connection';
import { barHeight, clock, linkKeeper, playerGlyphs, SEEK_STEP, seekTime } from '../../shared/waveform';
import { canChangeComment, canChangeMessage, commentsWith, optimistic, restoreMessage, settledComments, threadWith, type PendingComments } from '../../shared/messageEdits';
import { openAgents } from './actions';
import { agentFor, AgentAvatar } from './agentsUi';
import { useAutoGrow } from './autoGrow';
import { inboxRead, scrollRead, stepRow } from './inboxRead';
import { useListWindow } from './listWindow';
import { MicButton, useDictation, VoiceStrip } from './voice';
import { Downloadable } from './download';
import { canvasOriginal } from '../../shared/downloads';
import { mediaLabel } from '../../shared/captainMedia';
import { freshLinks, relinked } from '../../shared/fileLinks';
import { refreshLinks, useLinkWindow } from '../../shared/linkWindow';
import './Inbox.css';
import { keyCap } from './platform';
import { laterLabel, laterOptions } from '../../shared/inboxLater';
import { ViewTabs } from './ViewTabs';
import { useDropInto } from './paneDrop';
import { CANVAS, CANVAS_NAME } from '../../shared/canvasAgent';
import { ChannelPicker, chipRuns, useChannelTags, withChannelChips } from './ChannelTags';

/** The tabs, after ClickUp's Primary, Later and Cleared: read items stay in Primary until you put them in Later or archive them; Slack and Asana are a filter beside them. */
const TABS: { id: InboxView; label: Key }[] = [
  { id: 'primary', label: 'inbox.tab.primary' },
  { id: 'later', label: 'inbox.tab.later' },
  { id: 'archived', label: 'inbox.tab.archived' },
];
const SOURCES: InboxFilter[] = ['all', 'slack', 'asana'];
/** What an empty tab says, alone or under a source filter (`from`); caughtUp is Primary with Unread only. */
const EMPTY: Record<InboxView | 'caughtUp', { alone: Key; from: Key }> = {
  primary: { alone: 'inbox.empty.primary', from: 'inbox.emptyFrom.primary' },
  later: { alone: 'inbox.empty.later', from: 'inbox.emptyFrom.later' },
  archived: { alone: 'inbox.empty.archived', from: 'inbox.emptyFrom.archived' },
  caughtUp: { alone: 'inbox.empty.caughtUp', from: 'inbox.emptyFrom.caughtUp' },
};
/** A row's height with its gap, before it has been drawn and measured. */
const ROW_ESTIMATE = 76;
/** The tab, source and Unread only the Inbox was left on, so coming back to it keeps them. */
const last = { view: 'primary' as InboxView, filter: 'all' as InboxFilter, unreadOnly: false };
const APP = { google: 'Google Calendar', slack: 'Slack', asana: 'Asana', [CANVAS]: CANVAS_NAME } as const;
/** What the author did, said after their name. */
const KIND: Record<InboxItem['kind'], Key> = {
  mention: 'inbox.kind.mention', thread: 'inbox.kind.thread', assigned: 'inbox.kind.assigned', comment: 'inbox.kind.comment', completed: 'inbox.kind.completed', dm: 'inbox.kind.dm', reaction: 'inbox.kind.reaction',
  working: 'inbox.kind.working', ready: 'inbox.kind.ready', question: 'inbox.kind.question', failed: 'inbox.kind.failed',
};
const INBOX_PROVIDERS = new Set(['slack', 'asana', CANVAS]);

const smileIcon = (
  <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" aria-hidden="true">
    <circle cx="8" cy="8" r="6.2" />
    <path d="M5.6 9.6c.6.8 1.4 1.2 2.4 1.2s1.8-.4 2.4-1.2" />
    <path d="M6 6.4v.4M10 6.4v.4" strokeWidth="1.6" />
  </svg>
);
export const clipIcon = (
  <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M13.2 7.6 8 12.8a3.3 3.3 0 0 1-4.7-4.7l5.6-5.6a2.2 2.2 0 0 1 3.1 3.1L6.5 11.2a1.1 1.1 0 0 1-1.6-1.6l5-5" />
  </svg>
);
export const fileIcon = (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" aria-hidden="true">
    <path d="M4 1.8h5l3 3v9.4H4z" />
    <path d="M9 1.8v3h3" />
  </svg>
);
const playIcon = (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" aria-hidden="true">
    <rect x="1.8" y="2.8" width="12.4" height="10.4" rx="2" />
    <path d="M6.6 5.8v4.4L10.2 8z" fill="currentColor" />
  </svg>
);
const archiveIcon = (
  <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true">
    <rect x="1.8" y="2.5" width="10.4" height="3" rx=".8" />
    <path d="M2.8 5.5v5.2a.8.8 0 0 0 .8.8h6.8a.8.8 0 0 0 .8-.8V5.5M5.6 8h2.8" />
  </svg>
);
export const unreadIcon = (
  <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
    <circle cx="7" cy="7" r="4.6" fill="none" stroke="currentColor" strokeWidth="1.3" />
    <circle cx="7" cy="7" r="2" fill="currentColor" />
  </svg>
);
export const taskIcon = (
  <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="7" cy="7" r="5.2" />
    <path d="M4.9 7.1 6.3 8.5 9.2 5.6" />
  </svg>
);
const externalIcon = (
  <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M4.5 2.5h-2v7h7v-2M7 2.5h2.5V5M9.3 2.7 5.5 6.5" />
  </svg>
);
const syncIcon = (
  <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M11.6 6.2A4.7 4.7 0 0 0 3 4.1M2.4 7.8A4.7 4.7 0 0 0 11 9.9" />
    <path d="M3 1.9v2.2h2.2M11 12.1V9.9H8.8" />
  </svg>
);
const sendIcon = (
  <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M7 11.5V2.8M3.2 6.4 7 2.6l3.8 3.8" />
  </svg>
);
const chevronIcon = (
  <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M2.5 4 5 6.5 7.5 4" />
  </svg>
);
const trayIcon = (
  <svg width="28" height="28" viewBox="0 0 28 28" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden="true">
    <path d="M4 15.5 7 6.8A1.5 1.5 0 0 1 8.4 5.8h11.2A1.5 1.5 0 0 1 21 6.8l3 8.7V21a1.5 1.5 0 0 1-1.5 1.5h-17A1.5 1.5 0 0 1 4 21Z" />
    <path d="M4 15.5h5.5l1.5 2.5h6l1.5-2.5H24" />
  </svg>
);

/** The sidebar and tab icon. */
export function InboxIcon(): ReactElement {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" aria-hidden="true">
      <path d="M2 9 3.9 3.6a1 1 0 0 1 .9-.6h6.4a1 1 0 0 1 .9.6L14 9v3a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1Z" />
      <path d="M2 9h3.3l.9 1.5h3.6l.9-1.5H14" />
    </svg>
  );
}

function useNow(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(t);
  }, []);
  return now;
}

const hue = (s: string) => [...s].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) % 360, 7);
const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase())
    .join('') || '?';

/** The author's picture, or initials on a hue from their name. With `badge`, the provider's mark sits in a corner cut out of it. */
function Avatar({ item, size = 28, badge = true }: { item: InboxItem; size?: number; badge?: boolean }): ReactElement {
  const [src, fail] = useFaceSource(item.authorAvatar, size);
  if (item.provider === CANVAS && item.author === CANVAS_NAME)
    return <AgentAvatar agent={agentFor(CANVAS)} size={size} chat={size >= 24 && (item.kind === 'question' || item.kind === 'failed') ? { state: 'needs', need: item.kind, unread: false } : undefined} />;
  const face = (
    <span className={badge ? 'ibx-av cut' : 'ibx-av'} style={{ width: size, height: size, ['--h' as string]: hue(item.author) } as CSSProperties}>
      {src ? <img src={src} alt="" onError={fail} /> : <span className="ibx-ini">{initials(item.author)}</span>}
    </span>
  );
  if (!badge) return face;
  return (
    <span className="ibx-avb">
      {face}
      <span className="ibx-badge">
        <ProviderGlyph provider={item.provider} size={13} />
      </span>
    </span>
  );
}

/** The task an item became, as its YJ id once the main snapshot has it. */
function TaskRef({ id }: { id: string }): ReactElement {
  const t = useT();
  const task = useModel().task(id);
  return <span className="id">{task ? idOf(task) : t('inbox.task')}</span>;
}

function linkify(text: string): ReactNode[] {
  return text.split(/(https?:\/\/[^\s<>]+)/g).map((part, i) =>
    i % 2 ? (
      <a key={i} href={part} onClick={(e) => (e.preventDefault(), openExternal(part))}>
        {part}
      </a>
    ) : (
      part
    ),
  );
}

/** Plain text with the workspace's custom :emoji: as inline images. */
const withCustom = (nodes: ReactNode[], custom: Record<string, string>): ReactNode[] =>
  nodes.flatMap<ReactNode>((n, i) =>
    typeof n === 'string' ? customParts(n, custom).map((p, j) => (j % 2 ? <img key={i + ':' + j} className="emo" src={custom[p]} alt={':' + p + ':'} title={':' + p + ':'} /> : p)) : [n],
  );

/** Links, custom emoji, and @mentions in pink: known `names`, and on Slack (`loose`) any "@handle". */
const mentions = (text: string, names: readonly string[], loose: boolean, custom: Record<string, string>): ReactNode =>
  withChannelChips(text, (t) => mentionRuns(t, names, loose).map((r, i) => (r.mention ? <b key={i} className="ibx-at">{r.text}</b> : <span key={i}>{withCustom(linkify(r.text), custom)}</span>)));

/**
 * A whole message with a "Sent using" footer. On Slack (`loose`) it is mrkdwn, drawn with real lists, quotes, code and
 * bold; elsewhere it is plain text with "> " quotes as blockquotes. Plain runs go through mentions().
 */
function rich(full: string, names: readonly string[], loose: boolean, custom: Record<string, string> = {}): ReactNode[] {
  const { text, via } = sentVia(full);
  const runs = loose ? [<Markdown key="md" slack className="ibx-md" text={text} plain={(t) => mentions(t, names, loose, custom)} />] : quoteRuns(text).map((q, i) => (q.quote ? <blockquote key={i} className="ibx-quote">{mentions(q.text, names, loose, custom)}</blockquote> : <Fragment key={i}>{mentions(q.text, names, loose, custom)}</Fragment>));
  return via ? [...runs, <span key="via" className="ibx-via"><b>{t('inbox.sentUsing')}</b> {via}</span>] : runs;
}

/** A menu item; `checked` marks the one that's current, as in a status menu. */
export interface Action { label: string; icon: ReactNode; keys: string[]; run: () => void; checked?: boolean; /** A value item: its picker opens beside the menu on hover instead of running `run`. */ submenu?: () => Picker | undefined }
/** A menu open on one item (`id`), the Inbox's own (none), its source filter (`sources`) or an item's Later times (`later`). */
interface MenuState { x: number; y: number; id?: string; later?: boolean; sources?: boolean }

export function Inbox({ onOpenSettings }: { onOpenSettings?: () => void }): ReactElement {
  const t = useT();
  const { items, ready, error, source } = useInbox();
  const shown = useLoadState(ready);
  const { connections } = useIntegrations();
  const [filter, setFilterState] = useState<InboxFilter>(last.filter);
  const [view, setViewState] = useState<InboxView>(last.view);
  const [selected, setSelected] = useState<string | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const now = useNow();
  const focus = useUI().inboxFocus, paneLive = usePaneLive();
  /** The item on screen when none was picked, so an item arriving on top never takes the pane. */
  const [kept, setKept] = useState<string | null>(null);
  const [unreadOnly, setUnreadOnlyState] = useState(last.unreadOnly);
  const archived = useArchivedFrom(source, view === 'archived');
  const list = filterInbox(view === 'archived' ? archived.items : items, filter, selected ?? kept, view, now, unreadOnly);
  const setUnreadOnly = (on: boolean) => setUnreadOnlyState((last.unreadOnly = on));
  const setFilter = (f: InboxFilter) => setFilterState((last.filter = f));
  const setView = (v: InboxView) => {
    setViewState((last.view = v));
    setSelected(null);
    setKept(null);
  };
  const shownId = shownRow(selected, list.map((i) => i._id), kept);
  const current = list.find((i) => i._id === shownId) ?? null;
  useEffect(() => setKept(current?._id ?? null), [current?._id]);
  const listRef = useRef<HTMLDivElement>(null);
  const reads = inboxRead(setSelected, (id) => source && act(source.setRead([id], true)));
  useEffect(() => {
    const item = focus ? items.find((i) => i._id === focus) : null;
    if (!item) return;
    setFilter('all');
    setView('primary');
    setUnreadOnly(false);
    reads.pick(item);
    setUI({ inboxFocus: null });
  }, [focus, items]);

  const wasLive = useRef(paneLive);
  wasLive.current = paneLive;
  useEffect(() => {
    if (paneLive) setUI({ inboxItem: current ? { id: current._id, label: itemLabel(current) } : null });
  }, [current?._id, paneLive]);
  useEffect(() => () => { if (wasLive.current) setUI({ inboxItem: null }); }, []);

  const act = (work: Promise<unknown>) => void work.catch((e: unknown) => toast(integrationError(e), false, 'error'));

  const inboxConnections = connections.filter((c) => INBOX_PROVIDERS.has(c.provider)).map((c) => c._id).join(',');
  useEffect(() => {
    if (source && inboxConnections) for (const id of inboxConnections.split(',')) void source.syncNow(id).catch(() => undefined);
  }, [source, inboxConnections]);

/** Does `work` at once and says so; Undo (toast or ⌘Z) runs `undo`. */
  const undoable = (message: string, work: () => Promise<unknown>, undo: () => Promise<unknown>) => {
    const drop = pushUndoStep(() => undo().then(() => true, (e: unknown) => (toast(integrationError(e), false, 'error'), false)));
    toast(message, true);
    work().catch((e: unknown) => {
      drop();
      toast(integrationError(e), false, 'error');
    });
  };
  const sourceLabel = (f: InboxFilter) => (f === 'all' ? t('inbox.source.all') : APP[f]);
  /** Selection moves to the next item when the shown one leaves the list, or clears when they all go. */
  const leaving = (ids: string[]) => {
    if (!current || !ids.includes(current._id)) return;
    const rest = list.filter((i) => !ids.includes(i._id) || i._id === current._id);
    setSelected(ids.length === 1 ? neighbor(rest, current._id) : null);
    setKept(null);
  };

  /** Archives the items at once; Undo brings them back, read. */
  const archiveAll = (src: IntegrationsSource, ids: string[]) => {
    if (!ids.length) return;
    leaving(ids);
    undoable(ids.length === 1 ? t('inbox.toast.archived') : t('inbox.toast.archivedMany', { count: ids.length }), () => src.archive(ids), () => src.archive(ids, false));
  };
  /** Takes items out of Archived and back into the Inbox, read; Undo archives them again. */
  const unarchive = (src: IntegrationsSource, ids: string[]) => {
    leaving(ids);
    undoable(ids.length === 1 ? t('inbox.toast.moved') : t('inbox.toast.movedMany', { count: ids.length }), () => src.archive(ids, false), () => src.archive(ids));
  };
  /** Moves items to Later until `until`, or back to the Inbox now (null); Undo puts them back as they were. */
  const snoozeAll = (src: IntegrationsSource, chosen: InboxItem[], until: number | null) => {
    const ids = chosen.map((i) => i._id), unread = chosen.filter((i) => !i.read).map((i) => i._id);
    if (!ids.length) return;
    leaving(ids);
    if (until === null) return undoable(t('inbox.toast.movedMany', { count: ids.length }), () => src.snooze(ids, null), () => Promise.all(chosen.map((i) => (i.snoozedUntil ? src.snooze([i._id], i.snoozedUntil) : null))));
    undoable(t('inbox.toast.later', { when: laterLabel(until, Date.now()) }), () => src.snooze(ids, until), async () => {
      await src.snooze(ids, null);
      if (unread.length) await src.setRead(unread, false);
    });
  };
  const readAll = (src: IntegrationsSource, ids: string[]) => {
    if (ids.length) undoable(t('inbox.toast.readMany', { count: ids.length }), () => src.setRead(ids, true), () => src.setRead(ids, false));
  };
  /** The Later choices for these items, as a menu: L, T and W, and I to bring a snoozed item back now. */
  const laterMenu = (src: IntegrationsSource, chosen: InboxItem[]): Action[][] => [
    laterOptions(Date.now()).map((o) => ({ label: o.label, icon: I.clock, keys: [{ today: 'L', tomorrow: 'T', week: 'W' }[o.id]], run: () => snoozeAll(src, chosen, o.until) })),
    chosen.some((i) => i.snoozedUntil) ? [{ label: t('inbox.later.backNow'), icon: <InboxIcon />, keys: ['I'], run: () => snoozeAll(src, chosen, null) }] : [],
  ].filter((s) => s.length);

  const bulkActions = (src: IntegrationsSource): Action[][] => {
    const unread = list.filter((i) => !i.read).map((i) => i._id), read = list.filter((i) => i.read).map((i) => i._id), all = list.map((i) => i._id);
    const items: Action[] = [];
    if (view === 'archived') {
      if (all.length) items.push({ label: t('inbox.moveAllToInbox'), icon: <InboxIcon />, keys: [], run: () => unarchive(src, all) });
    } else {
      if (unread.length) items.push({ label: t('inbox.markAllRead'), icon: unreadIcon, keys: ['⇧', 'U'], run: () => readAll(src, unread) });
      if (view === 'later' && all.length) items.push({ label: t('inbox.moveAllToInbox'), icon: <InboxIcon />, keys: [], run: () => snoozeAll(src, list, null) });
      if (read.length && unread.length) items.push({ label: t('inbox.archiveAllRead'), icon: archiveIcon, keys: [], run: () => archiveAll(src, read) });
      if (all.length) items.push({ label: t('inbox.archiveAll'), icon: archiveIcon, keys: ['⇧', 'E'], run: () => archiveAll(src, all) });
    }
    return [items, linked ? [{ label: t('inbox.syncNow'), icon: syncIcon, keys: [], run: () => act(src.syncNow()) }] : []].filter((s) => s.length);
  };

  /** One item's actions, in this order (Preview and the keys read them by place): read, archive, task, open, copy, pin. */
  const actions = (src: IntegrationsSource, item: InboxItem): Action[] => [
    { label: t(item.read ? 'inbox.markUnread' : 'inbox.markRead'), icon: unreadIcon, keys: ['U'], run: () => act(src.setRead([item._id], !item.read)) },
    item.archived
      ? { label: t('inbox.moveToInbox'), icon: <InboxIcon />, keys: ['E'], run: () => unarchive(src, [item._id]) }
      : { label: t('inbox.archive'), icon: archiveIcon, keys: ['E'], run: () => archiveAll(src, [item._id]) },
    {
      label: t(item.taskId ? 'inbox.openTask' : 'inbox.createTask'),
      icon: taskIcon,
      keys: ['N'],
      run: () => {
        if (item.taskId) return openTaskPanel(getModel().task(item.taskId));
        openQuick('todo', { title: '', notes: '', link: item.url, pending: aiTaskDraft(src, item), onCreated: (taskId) => void src.setTask(item._id, taskId) });
      },
    },
    { label: t('inbox.openIn', { app: APP[item.provider] }), icon: externalIcon, keys: ['O'], run: () => openExternal(item.url) },
    {
      label: t('inbox.copyLink'),
      icon: I.link,
      keys: ['L'],
      run: () => {
        if (!item.url) return toast(t('inbox.toast.noLink'), false, 'error');
        void navigator.clipboard.writeText(item.url);
        toast(t('inbox.toast.linkCopied'));
      },
    },
    ...(item.provider === CANVAS ? [] : [{ label: t(item.pinnedAt ? 'inbox.unpin' : 'inbox.pin'), icon: I.pin, keys: ['P'], run: () => act(src.pin([item._id], !item.pinnedAt)) }]),
  ];

  useEffect(() => {
    if (!paneLive) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey || menu || layerOpen()) return;
      if ((e.target as Element | null)?.closest?.('input,textarea,select,[contenteditable],[role="dialog"]')) return;
      const control = (e.target as Element | null)?.closest?.('button,a');
      if (e.key === 'Enter' && control && !control.matches('.ni.on,[role="tab"][aria-selected="true"]')) return;
      const step = (d: 1 | -1) => {
        const next = stepRow(list, current?._id ?? null, d);
        if (next) reads.pick(next);
      };
      const byKey: Record<string, () => void> = { j: () => step(1), ArrowDown: () => step(1), k: () => step(-1), ArrowUp: () => step(-1) };
      if (current && source) {
        const [read, archive, task, open, copy, pin] = actions(source, current);
        Object.assign(byKey, { Enter: () => reads.pick(current), u: read.run, e: archive.run, Backspace: archive.run, Delete: archive.run, n: task.run, o: open.run, l: copy.run, ...(pin ? { p: pin.run } : {}) });
        if (!current.archived) byKey.z = () => openLater(current._id);
      }
      if (source && list.length && view !== 'archived') {
        const unread = list.filter((x) => !x.read).map((x) => x._id);
        Object.assign(byKey, { U: () => readAll(source, unread), E: () => archiveAll(source, list.map((x) => x._id)) });
      }
      const f = byKey[e.key];
      if (!f) return;
      e.preventDefault();
      if (!e.repeat || /^(j|k|Arrow)/.test(e.key)) f();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  });

  const openMenu = (e: ReactMouseEvent, id: string) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({ x: e.clientX, y: e.clientY, id });
  };
  /** Later's times for an item, under its row's Later button, or under the row when Z opened it. */
  const openLater = (id: string, anchor?: Element) => {
    const at = (anchor ?? listRef.current?.querySelector(`[data-id="${id}"]`))?.getBoundingClientRect();
    setMenu({ x: at ? Math.max(8, at.right - 240) : 200, y: at ? at.bottom + 4 : 120, id, later: true });
  };
  const laterAction = (item: InboxItem): Action => ({
    label: t(item.snoozedUntil ? 'inbox.later.change' : 'inbox.later'),
    icon: I.clock,
    keys: ['Z'],
    run: () => openLater(item._id),
    submenu: source ? () => ({ placeholder: t('inbox.later.until'), letters: true, items: (q) => laterMenu(source, [item]).flat().filter((a) => a.label.toLowerCase().includes(q.toLowerCase())) }) : undefined,
  });

  const linked = connections.some((c) => INBOX_PROVIDERS.has(c.provider));
  const menuItem = menu?.id ? list.find((i) => i._id === menu.id) ?? items.find((i) => i._id === menu.id) : null;
  const itemActions = source && menuItem ? actions(source, menuItem) : null;
  const sourceMenu: Action[][] = [SOURCES.map((s) => ({ label: sourceLabel(s), icon: s === 'all' ? <InboxIcon /> : <ProviderGlyph provider={s} size={14} />, keys: [], checked: filter === s, run: () => setFilter(s) }))];
  const menuSections =
    !menu || !source ? null
    : menu.sources ? sourceMenu
    : !menu.id ? bulkActions(source)
    : menu.later ? (menuItem ? laterMenu(source, [menuItem]) : null)
    : itemActions && menuItem ? [[...itemActions.slice(5), ...itemActions.slice(0, 2), ...(menuItem.archived ? [] : [laterAction(menuItem)]), itemActions[2]!], itemActions.slice(3, 5)] : null;
  const pinnedCount = view === 'later' || view === 'archived' ? 0 : list.filter((i) => i.pinnedAt).length;
  const rows = list.flatMap((item, n): ({ sec: string; key: string } | { item: InboxItem; key: string })[] => [...(pinnedCount && (n === 0 || n === pinnedCount) ? [{ sec: t(n === 0 ? 'inbox.pinned' : 'inbox.recent'), key: n === 0 ? 'sec:pinned' : 'sec:recent' }] : []), { item, key: item._id }]);
  const win = useListWindow(listRef, rows.map((r) => r.key), { estimate: ROW_ESTIMATE });
  useLayoutEffect(() => win.reveal(rows.findIndex((r) => r.key === current?._id)), [current?._id]);
  const laterCount = filterInbox(items, filter, null, 'later', now).length;
  /** What a row offers on hover, as ClickUp's Inbox does: read or unread, Later, and archive (or back to the Inbox). */
  const quickActions = (src: IntegrationsSource, item: InboxItem): Action[] => {
    const [read, archive] = actions(src, item);
    return item.archived ? [archive!] : [read!, laterAction(item), archive!];
  };
  /**
   * The rows' handlers stay the same from one redraw to the next and read the Inbox as it is when they run, so j and k
   * redraw only the two rows whose selection changed (InboxRow is memoised).
   */
  const live = useRef({ reads, openMenu, quickActions, source });
  live.current = { reads, openMenu, quickActions, source };
  const rowHandlers = useMemo(() => ({
    onSelect: (item: InboxItem) => live.current.reads.pick(item),
    onMenu: (e: ReactMouseEvent, item: InboxItem) => {
      live.current.reads.select(item);
      live.current.openMenu(e, item._id);
    },
    quick: (item: InboxItem): Action[] => (live.current.source ? live.current.quickActions(live.current.source, item) : []),
  }), []);

  return (
    <section className="view ibx">
      <div className="vh">
        <span className="vt">{t('inbox.title')}</span>
        <ViewTabs label={t('inbox.views')} tabs={TABS.map((tab) => ({ id: tab.id, label: t(tab.label), ...(tab.id === 'later' ? { count: laterCount } : {}) }))} value={view} onChange={setView} />
        <span className="sp" />
        {view === 'primary' && (items.length || linked) ? (
          <button className={`btn ghost ibx-src ${unreadOnly ? 'on' : ''}`} aria-pressed={unreadOnly} title={t('inbox.unreadOnly.title')} onClick={() => setUnreadOnly(!unreadOnly)}>
            {unreadIcon}
            {t('inbox.unreadOnly')}
          </button>
        ) : null}
        {source && linked ? (
          <button
            className={`btn ghost ibx-src ${filter === 'all' ? '' : 'on'}`}
            aria-haspopup="menu"
            aria-label={t('inbox.filterBySource')}
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setMenu({ x: r.right - 200, y: r.bottom + 4, sources: true });
            }}
          >
            {filter === 'all' ? null : <ProviderGlyph provider={filter} size={13} />}
            {sourceLabel(filter)}
            {chevronIcon}
          </button>
        ) : null}
        {source && (list.length || linked) ? (
          <button
            className="btn icon ghost"
            aria-label={t('inbox.actions')}
            aria-haspopup="menu"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setMenu({ x: r.right - 220, y: r.bottom + 4 });
            }}
          >
            {I.dots}
          </button>
        ) : null}
      </div>
      {error ? (
        <div className="ibx-alert" role="alert">
          {error}
        </div>
      ) : null}
      {shown === 'loading' ? (
        <ListSkeleton label={t('inbox.loading')} widths={[58, 72, 44, 66]} round />
      ) : shown === 'offline' ? (
        <Offline what="inbox" />
      ) : !list.length ? (
        <div className="ibx-empty">
          {trayIcon}
          {linked || items.length ? (
            <>
              <p>{filter === 'all' ? t(EMPTY[view === 'primary' && unreadOnly ? 'caughtUp' : view].alone) : t(EMPTY[view === 'primary' && unreadOnly ? 'caughtUp' : view].from, { app: APP[filter] })}</p>
              {view === 'later' ? <p className="ibx-hint">{t('inbox.laterHint')}</p> : null}
            </>
          ) : (
            <>
              <p>{t('inbox.connect')}</p>
              {onOpenSettings ? (
                <button className="btn" onClick={onOpenSettings}>
                  {t('inbox.openSettings')}
                </button>
              ) : null}
            </>
          )}
        </div>
      ) : (
        <div className="ibx-body">
          <div className="ibx-list" ref={listRef} role="listbox" aria-label={t('inbox.list')}>
            <div className="ibx-gap" style={{ height: win.before }} />
            {rows.slice(win.start, win.end).map((row) =>
              'sec' in row ? (
                <div key={row.key} className={`ibx-sec${row.key === 'sec:recent' ? ' next' : ''}`} data-id={row.key}>
                  {row.sec}
                </div>
              ) : (
                <InboxRow
                  key={row.key}
                  item={row.item}
                  on={row.item._id === current?._id}
                  now={now}
                  quick={source ? rowHandlers.quick : undefined}
                  onSelect={rowHandlers.onSelect}
                  onMenu={rowHandlers.onMenu}
                />
              ),
            )}
            <div className="ibx-gap" style={{ height: win.after }} />
          </div>
          {current && source ? <Preview key={current._id} item={current} source={source} actions={actions(source, current)} later={current.archived ? undefined : laterAction(current)} onScrollRead={current.read ? undefined : () => reads.pick(current)} /> : <div className="ibx-pane" />}
        </div>
      )}
      {menu && menuSections ? <Menu x={menu.x} y={menu.y} sections={menuSections} onClose={() => setMenu(null)} /> : null}
    </section>
  );
}

/** How often an open Slack thread is refetched while Kepler is focused. */
const THREAD_REFRESH_MS = 30_000;

/** What the lightbox steps through; `video` plays in place of the image, `link` opens it in its app. */
type Media = { url: string; thumb?: string; width?: number; height?: number; video?: string; link?: string; caption?: string; name?: string; title?: string };
/**
 * One Inbox list row. Its preview is plain text, so only `unread` sets the row's weight and colour. `quick` (the hover
 * actions over the time) is asked again when one is clicked, so a row that didn't redraw still acts on the Inbox as it is.
 */
export const InboxRow = memo(function InboxRow({ item, on, now, quick, onSelect, onMenu }: { item: InboxItem; on: boolean; now: number; quick?: (item: InboxItem) => Action[]; onSelect: (item: InboxItem) => void; onMenu: (e: ReactMouseEvent, item: InboxItem) => void }): ReactElement {
  const t = useT();
  const later = item.snoozedUntil && item.snoozedUntil > now ? item.snoozedUntil : null;
  const acts = quick?.(item);
  return (
    <div role="option" data-id={item._id} aria-selected={on} className={`ibx-row ${on ? 'on' : ''} ${item.read ? '' : 'unread'}`} onClick={() => onSelect(item)} onContextMenu={(e) => onMenu(e, item)}>
      {acts?.length ? (
        <div className="ibx-quick" onClick={(e) => e.stopPropagation()}>
          {acts.map((a, i) => (
            <button key={a.label} className="btn icon ghost" title={`${a.label}  ${a.keys.join('')}`} aria-label={a.label} onClick={() => quick?.(item)[i]?.run()}>
              {a.icon}
            </button>
          ))}
        </div>
      ) : null}
      <i className="ibx-dot" aria-label={item.read ? undefined : t('inbox.row.unread')} />
      <Avatar item={item.latest ? { ...item, author: item.latest.author, authorAvatar: item.latest.authorAvatar } : item} />
      <div className="ibx-rt">
        <div className="ibx-l1">
          <span className="ibx-author">{item.latest?.author ?? item.author}</span>
          <span className={`ibx-time ${later ? 'later' : ''}`} title={later ? t('inbox.later.back', { when: new Date(later).toLocaleString(locale(), hourOpt()) }) : new Date(item.createdAt).toLocaleString(locale(), hourOpt())}>
            {later ? <>{I.clock}{laterLabel(later, now)}</> : relativeTime(item.createdAt, now)}
            {item.pinnedAt ? <span className="ibx-pin" aria-label={t('inbox.pinned')}>{I.pin}</span> : null}
          </span>
        </div>
        <div className="ibx-title">{previewText(sentVia(item.latest ? item.latest.text : item.title).text)}</div>
        <div className="ibx-ctx">
          {item.reactions?.length ? (
            <span className="ibx-rx">
              {item.reactions.slice(0, 4).map((r) => <Emoji key={r.name} name={r.name} image={r.image} />)}
            </span>
          ) : null}
          {rowContext(item)}
        </div>
      </div>
    </div>
  );
});

export type Shown = { images: Media[]; start: number };

/** The last thread seen for each item, shown at once when you come back while a fresh copy loads. */
const threadCache = new Map<string, ThreadMessage[]>();

/** Inbox's and Agents' list while it loads: rows of an avatar and two lines, `widths` in percent, beside an empty pane. */
export function ListSkeleton({ label, widths, round = false }: { label: string; widths: number[]; round?: boolean }): ReactElement {
  return (
    <div className="ibx-body">
      <div className="ibx-list skel" aria-busy="true" aria-label={label}>
        {widths.map((w) => (
          <div key={w} className="skrow">
            <span className={round ? 'av round' : 'av'} />
            <span className="ls">
              <i style={{ width: `${w}%` }} />
              <i style={{ width: `${w + 20}%` }} />
            </span>
          </div>
        ))}
      </div>
      <div className="ibx-pane" />
    </div>
  );
}

/** An image that fades in once loaded instead of popping in, and shows at once when it's already cached. */
function Pic({ className, ...props }: ImgHTMLAttributes<HTMLImageElement>): ReactElement {
  const [ok, setOk] = useState(false);
  return (
    <img
      {...props}
      alt=""
      className={`pic ${ok ? 'ok' : ''} ${className ?? ''}`}
      ref={(el) => void (el?.complete && el.naturalWidth && !ok && setOk(true))}
      onLoad={() => setOk(true)}
    />
  );
}

function Preview({ item, source, actions, later, onScrollRead }: { item: InboxItem; source: IntegrationsSource; actions: Action[]; later?: Action; onScrollRead?: () => void }): ReactElement {
  const t = useT();
  const [read, archive, task, open, copy, pin] = actions;
  const scrollReads = useRef(onScrollRead);
  scrollReads.current = onScrollRead;
  const byHand = useMemo(() => scrollRead(() => scrollReads.current?.()), [item.read]);
  const inDoc = (e: { currentTarget: HTMLElement; target: EventTarget }) => e.currentTarget.contains(e.target as Node);
  const [shown, setShown] = useState<Shown | null>(null);
  const [thread, setThread] = useState<ThreadMessage[] | null>(() => threadCache.get(item._id) ?? null);
  /** When your last reply here posted, so a read that started before it can't take it off screen. */
  const postedAt = useRef(0);
  /** Each quick reply's posted ts, with the key its drawn copy had, so the row settles in place without being redrawn. */
  const [settled, setSettled] = useState<ReadonlyMap<string, string>>(() => new Map());
  const replyKey = draftKey(item), offered = useOfferedDraft(replyKey);
  useEffect(() => {
    const text = offered === undefined ? undefined : takeDraft(replyKey);
    if (text === undefined) return;
    drafts.update(replyKey, (d) => ({ ...d, ...readDraft(mergeDraft(JSON.stringify(d), text)) }));
  }, [offered, replyKey]);
  const [picker, setPicker] = useState<{ ts: string; x: number; y: number } | null>(null);
  const [tip, setTip] = useState<{ ts?: string; name: string; x: number; y: number; below: boolean } | null>(null);
  const tipOn = (ts: string | undefined, name: string) => ({
    onMouseEnter: (e: ReactMouseEvent<HTMLElement>) => {
      const r = e.currentTarget.getBoundingClientRect(), below = r.top < 96;
      setTip({ ts, name, x: Math.min(Math.max(r.left + r.width / 2, 130), window.innerWidth - 130), y: below ? r.bottom + 6 : r.top - 6, below });
    },
    onMouseLeave: () => setTip(null),
  });
  const tipped = tip && (tip.ts === undefined ? item.reactions?.find((r) => r.name === tip.name) : thread?.find((m) => m.ts === tip.ts)?.reactions?.find((r) => r.name === tip.name));
  const [baseline] = useState(() => threadBaseline(item));
  const scrolled = useRef(false);
  const userScrolled = useRef(false);
  const doc = useRef<HTMLDivElement>(null);
  const [cleared, setCleared] = useState<ReadonlySet<string>>(new Set());
  const custom = useCustomEmoji(item, source);
  const autoScrollUntil = useRef(0);
  const toBottom = (smooth = false) => {
    const pane = doc.current;
    if (!pane) return;
    autoScrollUntil.current = Date.now() + 700;
    pane.scrollTo({ top: pane.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  };
  /** New-message dots fade once they've been on screen a moment, or as you scroll them into view. */
  const clearVisible = (settled = false) => {
    const pane = doc.current;
    if (!pane || (!settled && Date.now() < autoScrollUntil.current)) return;
    userScrolled.current = pane.scrollHeight - pane.scrollTop - pane.clientHeight > 80;
    const { top, bottom } = pane.getBoundingClientRect();
    const seen = [...pane.querySelectorAll<HTMLElement>('.ibx-tm[data-new]')]
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.top >= top && r.top < bottom - 40;
      })
      .map((el) => el.dataset.new!);
    if (seen.some((ts) => !cleared.has(ts))) setCleared((c) => new Set([...c, ...seen]));
  };
  /** Keeps you at the newest message when a refresh brings more, unless you've scrolled up to read. */
  const show = (t: ThreadMessage[] | null) => {
    const pane = doc.current;
    const atBottom = !pane || pane.scrollHeight - pane.scrollTop - pane.clientHeight < 80;
    const next = t && keepPosted(t, threadCache.get(item._id) ?? null, postedAt.current);
    if (next) threadCache.set(item._id, next);
    setThread(next);
    if (atBottom && scrolled.current) requestAnimationFrame(() => toBottom(true));
  };
  /** Moves on each link window, or when a picture fails to load, so the thread is read again with fresh file links. */
  const linkWindow = useLinkWindow();
  useEffect(() => {
    if (item.provider !== 'slack') return;
    let live = true;
    const load = () => source.thread(item._id).then((t) => live && show(t), () => undefined);
    load();
    const tick = setInterval(() => document.hasFocus() && load(), THREAD_REFRESH_MS);
    window.addEventListener('focus', load);
    return () => {
      live = false;
      clearInterval(tick);
      window.removeEventListener('focus', load);
    };
  }, [item._id, linkWindow]);
  /** The newest signed link for each file on screen, for media opened before the thread or list re-signed it. */
  const fresh = useMemo(() => freshLinks([...(item.images ?? []).map((i) => i.url), ...(thread ?? []).flatMap((m) => (m.attachments ?? []).flatMap((a) => [a.thumb, a.full, a.stream]))]), [item.images, thread]);
  const latest = thread?.at(-1)?.ts;
  useEffect(() => {
    if (latest && !(item.threadSeen && Number(item.threadSeen) >= Number(latest))) source.seeThread(item._id, latest).catch(() => undefined);
  }, [latest]);
  useLayoutEffect(() => {
    if (!thread || scrolled.current) return;
    scrolled.current = true;
    toBottom();
  }, [thread]);
  useEffect(() => {
    if (!thread) return;
    const t = setTimeout(() => document.hasFocus() && clearVisible(true), 1200);
    return () => clearTimeout(t);
  }, [thread]);
  useEffect(() => {
    const content = doc.current?.firstElementChild?.parentElement;
    if (!content) return;
    const stay = new ResizeObserver(() => scrolled.current && !userScrolled.current && toBottom());
    for (const child of content.children) stay.observe(child);
    return () => stay.disconnect();
  }, [!!thread]);
  /** Your replies here that haven't settled (shared/replies): they keep going, and keep Retry, if you move to another item. */
  const sends = useReplies(item._id, myTexts(item, thread), {
    sent: (t, key) => {
      const at = landedTs(thread, t);
      if (at) setSettled((s) => new Map(s).set(at, key));
      setThread(t);
      requestAnimationFrame(() => toBottom(true));
    },
    posted: (m, drawn, key) => {
      postedAt.current = Number(m.ts) * 1000 - 1000;
      setSettled((s) => new Map(s).set(m.ts, key));
      setThread((t) => {
        const next = withPosted(t ?? [itemMessage(item)], m, drawn);
        threadCache.set(item._id, next);
        return next;
      });
    },
  });
  const connected = useConnectedFrom(source);
  const drawnSends = sends.map((r) => ({ key: r.key, m: outgoing(r, connected) }));
  const sendCount = sends.length;
  const shownSends = useRef(sendCount);
  useEffect(() => {
    if (sendCount > shownSends.current) requestAnimationFrame(() => toBottom(true));
    shownSends.current = sendCount;
  }, [sendCount]);
  const react = (ts: string, name: string, on: boolean, image?: string) => {
    setThread((t) => t && t.map((m) => (m.ts === ts ? { ...m, reactions: toggled(m.reactions ?? [], name, on, image) } : m)));
    source.react(item._id, ts, name, on).then((t) => {
      setThread(t);
      if (on) setCleared((c) => new Set([...c, ...t.filter((m) => Number(m.ts) <= Number(ts) && isNewInThread(m, baseline)).map((m) => m.ts)]));
    }, (e: unknown) => {
      toast(integrationError(e), false, 'error');
      source.thread(item._id).then(setThread, () => undefined);
    });
  };
  const draftTask = (m: ThreadMessage) => openQuick('todo', { title: '', notes: '', link: m.url ?? item.url, pending: aiTaskDraft(source, item, m) });
  /** The message or Asana comment being edited in place (its ts or story gid), the ⋯ menu, and a delete awaiting its confirmation. */
  const [editing, setEditing] = useState<string | null>(null);
  const [moreAt, setMoreAt] = useState<{ sections: Action[][]; x: number; y: number } | null>(null);
  const [doomed, setDoomed] = useState<{ message: string; what: string } | null>(null);
  const [pendingComments, setPendingComments] = useState<PendingComments>({});
  const comments = commentsWith(item.comments ?? [], pendingComments);
  useEffect(() => setPendingComments((p) => settledComments(p, item.comments ?? [])), [item.comments]);
  const failed = (e: unknown) => toast(integrationError(e), false, 'error');
  const dropPending = (gid: string) => (p: PendingComments) => Object.fromEntries(Object.entries(p).filter(([k]) => k !== gid));
  /** Edits (text) or deletes (null) one of your messages, shown at once and taken back if Slack or Asana refuses. */
  const change = (message: string, text: string | null, mentions: Mention[] = []) => {
    setEditing(null);
    const call = () => (text === null ? source.deleteMessage(item._id, message) : source.editMessage(item._id, message, text, mentions));
    if (item.provider === 'asana') return void optimistic(setPendingComments, (p) => ({ ...p, [message]: text }), dropPending(message), () => call().then(() => null), failed);
    const before = thread ?? [];
    void optimistic(setThread, (t) => t && threadWith(t, message, text), (t) => t && restoreMessage(t, before, message), call, failed);
  };
  const copyText = (text: string) => {
    void navigator.clipboard.writeText(text);
    toast(t('inbox.toast.textCopied'));
  };
  const copyLinkOf = (url: string | undefined) => {
    if (!url) return toast(t('inbox.toast.messageNoLink'), false, 'error');
    void navigator.clipboard.writeText(url);
    toast(t('inbox.toast.linkCopied'));
  };
  /** The ⋯ menu on a message: copy its text or link, and for your own, edit or delete it. */
  const more = (e: ReactMouseEvent<HTMLElement>, message: string, text: string, url: string | undefined, mine: boolean, what: string) => {
    const r = e.currentTarget.getBoundingClientRect();
    const copies: Action[] = [
      { label: t('inbox.copyText'), icon: I.copy, keys: [], run: () => copyText(slackLinkLabels(text)) },
      { label: t('inbox.copyLink'), icon: I.link, keys: [], run: () => copyLinkOf(url) },
    ];
    const own: Action[] = mine
      ? [
          { label: t('inbox.editMessage'), icon: I.pencil, keys: [], run: () => setEditing(message) },
          { label: t('inbox.deleteMessage'), icon: I.trash, keys: [], run: () => setDoomed({ message, what }) },
        ]
      : [];
    setMoreAt({ sections: [own, copies].filter((s) => s.length), x: r.right - 200, y: r.bottom + 4 });
  };
  const editor = (message: string, text: string) => (
    <Reply key={message} item={item} source={source} thread={thread} edit={{ text, onSave: (t, mentions) => (t === text ? setEditing(null) : change(message, t, mentions)), onCancel: () => setEditing(null) }} />
  );
  const loose = item.provider === 'slack';
  const names = [item.author, ...(thread ?? []).map((m) => m.author), ...(item.comments ?? []).map((c) => c.author)];
  const imageList = (list: Shown['images']) =>
    list.length ? (
      <div className="ibx-imgs">
        {list.map((img, i) => {
          const tall = img.width && img.height && img.height > img.width * 1.25 ? Math.min(360, (240 * img.height) / img.width) : 0;
          return (
            <button key={img.url} type="button" className="ibx-img" aria-label={t('inbox.viewImage')} onClick={() => setShown({ images: list, start: i })}>
              <Pic src={img.thumb ?? img.url} width={img.width} height={img.height} className={tall ? 'tall' : undefined} style={tall ? { width: 240, height: tall } : undefined} onError={refreshLinks} />
            </button>
          );
        })}
      </div>
    ) : null;
  const conversation = thread && (thread.length > 1 || item.kind === 'dm');
  const slackSends = item.provider === 'slack' ? drawnSends : [];
  const commentSends = item.provider === 'slack' ? [] : drawnSends;
  const rows = thread ?? (slackSends.length ? [itemMessage(item)] : null);
  const sendOf = new Map<ThreadMessage, { key: string; m: OutgoingMessage }>(slackSends.map((s) => [s.m, s]));
  const when = new Date(item.createdAt);
  return (
    <article className="ibx-pane" aria-label={item.title}>
      <div className="ibx-ph">
        <button type="button" className="ibx-src" aria-label={open.label} onClick={open.run}>
          <ProviderGlyph provider={item.provider} size={14} />
          <span>{item.context}</span>
          {item.kind !== 'dm' && (inThread(item) || conversation) ? (
            <>
              <span className="ibx-src-sep">{I.right}</span>
              <span className="ibx-src-thread">{t('inbox.thread')}</span>
            </>
          ) : null}
        </button>
        <span className="sp" />
        {item.provider === CANVAS && chatKeyOf(item) ? (
          <button className="btn ghost ibx-task" onClick={() => openAgents(chatKeyOf(item))}>
            {t('inbox.openInAgents')}
          </button>
        ) : null}
        <button className="btn icon ghost" title={`${read.label}  U`} aria-label={read.label} onClick={read.run}>
          {read.icon}
        </button>
        {pin ? (
          <button className={`btn icon ghost ${item.pinnedAt ? 'ibx-pinned' : ''}`} title={`${pin.label}  P`} aria-label={pin.label} aria-pressed={!!item.pinnedAt} onClick={pin.run}>
            {pin.icon}
          </button>
        ) : null}
        {item.url ? (
          <button className="btn icon ghost" title={`${copy.label}  L`} aria-label={copy.label} onClick={copy.run}>
            {copy.icon}
          </button>
        ) : null}
        {later ? (
          <button className="btn icon ghost" title={`${later.label}  Z`} aria-label={later.label} onClick={later.run}>
            {later.icon}
          </button>
        ) : null}
        <button className="btn icon ghost" title={`${archive.label}  E`} aria-label={archive.label} onClick={archive.run}>
          {archive.icon}
        </button>
        <button className="btn ghost ibx-task" title={`${task.label}  C`} onClick={task.run}>
          {task.icon}
          {item.taskId ? <TaskRef id={item.taskId} /> : t('inbox.createTask')}
        </button>
      </div>
      <div
        className="ibx-doc"
        ref={doc}
        onScroll={() => clearVisible()}
        onWheel={(e) => inDoc(e) && byHand.wheel(e)}
        onTouchStart={(e) => inDoc(e) && e.touches[0] && byHand.touchStart(e.touches[0].clientY)}
        onTouchMove={(e) => inDoc(e) && e.touches[0] && byHand.touchMove(e.touches[0].clientY)}
      >
        {titleRepeatsBody(item) || item.kind === 'working' ? null : <h1>{item.title}</h1>}
        <div className="ibx-by">
          <Avatar item={item} size={20} badge={false} />
          <b>{item.author}</b>
          <span>
            {t(KIND[item.kind])} · {formatDate(when, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', ...hourOpt() })}
          </span>
        </div>
        {item.reactions?.length ? (
          <div className="ibx-reacts ibx-rxs" aria-label={t('inbox.reactions')}>
            {item.reactions.map((r) => (
              <span key={r.name} className="ibx-react" {...tipOn(undefined, r.name)}>
                <Emoji name={r.name} image={r.image} />
                <span>{r.by.length}</span>
              </span>
            ))}
          </div>
        ) : null}
        {item.due || item.section ? (
          <div className="ibx-facts">
            {item.due ? (
              <span className={`ibx-fact ${dueLabel(item.due).late ? 'late' : ''}`}>
                {dueLabel(item.due).late ? I.calX : I.cal}
                {dueLabel(item.due).text}
              </span>
            ) : null}
            {item.section ? <span className="ibx-fact">{item.section}</span> : null}
          </div>
        ) : null}
        {rows ? (
          <section className={`ibx-thread ${conversation ? '' : 'single'}`} aria-label={t(conversation ? 'inbox.conversation' : 'inbox.message')}>
            {[...rows, ...slackSends.map((s) => s.m)].map((m, i) => {
              const going = sendOf.get(m);
              const own = conversation && item.kind !== 'dm' && m.ts === slackTs(item);
              const self = m.ts === slackTs(item);
              const fresh = isNewInThread(m, baseline);
              const pics: Shown['images'] = self && item.images?.length ? item.images : (m.attachments ?? []).filter((a) => a.kind === 'image' && a.thumb).map((a) => ({ url: a.full ?? a.thumb!, thumb: a.thumb, width: a.width, height: a.height }));
              const videos = (m.attachments ?? []).filter((a) => a.kind === 'video' && a.thumb);
              const others = (m.attachments ?? []).filter((a) => !a.thumb || a.kind === 'file');
              return (
                <div key={going ? `send:${going.key}` : settled.has(m.ts) ? `send:${settled.get(m.ts)}` : m.ts} className={`ibx-tm ${own ? 'own' : ''} ${editing === m.ts ? 'editing' : ''}`} data-new={fresh ? m.ts : undefined}>
                  {fresh ? <i className={`ibx-tm-new ${cleared.has(m.ts) ? 'gone' : ''}`} aria-label={cleared.has(m.ts) ? undefined : t('inbox.new')} /> : null}
                  <Avatar item={{ ...item, author: m.author, authorAvatar: m.authorAvatar }} size={20} badge={false} />
                  <div className="ibx-cm-b">
                    <div className="ibx-cm-h">
                      <b>{m.author}</b>
                      <span title={new Date(Number(m.ts) * 1000).toLocaleString(locale(), hourOpt())}>{relativeTime(Number(m.ts) * 1000, Date.now())}</span>
                      {i === 0 && conversation && item.kind !== 'dm' ? <span className="ibx-tm-tag">{t('inbox.startedThread')}</span> : null}
                    </div>
                    {editing === m.ts ? editor(m.ts, slackLinkLabels(m.text)) : m.md && !self ? <Markdown className="ibx-cm-t ibx-md" text={emojify(m.text)} plain={(t) => mentions(t, names, loose, custom)} /> : (self && !m.edited ? item.body || m.text : m.text) ? <div className="ibx-cm-t" dir="auto"><Folded text={emojify(self && !m.edited ? item.body || m.text : m.text)} render={(t) => rich(t, names, loose, custom)} />{m.edited ? <span className="ibx-edited"> {t('inbox.edited')}</span> : null}</div> : null}
                    {m.edited && m.md && !self && editing !== m.ts ? <span className="ibx-edited">{t('inbox.edited')}</span> : null}
                    {imageList(pics)}
                    {videos.length ? (
                      <div className="ibx-imgs">
                        {videos.map((v) => (
                          <button
                            key={v.id}
                            type="button"
                            className="ibx-img ibx-vid"
                            aria-label={t('inbox.play', { name: v.name })}
                            onClick={() => {
                              if (!v.stream) return v.url && openExternal(v.url);
                              const media: Media[] = [...pics, ...videos.map((x) => ({ url: x.thumb ?? '', width: x.width, height: x.height, video: x.stream, link: x.url }))];
                              setShown({ images: media, start: pics.length + videos.indexOf(v) });
                            }}
                          >
                            {v.thumb ? <Pic src={v.thumb} width={v.width} height={v.height} onError={refreshLinks} /> : <span className="ibx-vid-blank" />}
                            <span className="ibx-vid-play">{playIcon}</span>
                            <span className="ibx-vid-name">{v.name}</span>
                          </button>
                        ))}
                      </div>
                    ) : null}
                    {others.length ? (
                      <div className="ibx-files">
                        {others.map((f) => (
                          <button key={f.id} type="button" className="ibx-file" onClick={() => f.url && openExternal(f.url)}>
                            {f.kind === 'video' ? playIcon : fileIcon}
                            <span className="lab">{f.name}</span>
                            {f.size ? <span className="sz">{fileSize(f.size)}</span> : null}
                          </button>
                        ))}
                      </div>
                    ) : null}
                    {going ? <SendLine send={going.m.send} /> : null}
                    {m.reactions?.length ? (
                      <div className="ibx-reacts">
                        {m.reactions.map((r) => (
                          <button key={r.name} type="button" className={`ibx-react ${r.mine ? 'mine' : ''}`} aria-pressed={!!r.mine} aria-label={`${r.name}, ${r.count}`} onClick={() => react(m.ts, r.name, !r.mine)} {...tipOn(m.ts, r.name)}>
                            <Emoji name={r.name} image={r.image} />
                            <span>{r.count}</span>
                          </button>
                        ))}
                        <button type="button" className="ibx-react add" aria-label={t('inbox.addReaction')} onClick={(e) => setPicker({ ts: m.ts, ...anchor(e.currentTarget) })}>
                          {smileIcon}
                        </button>
                      </div>
                    ) : null}
                  </div>
                  <div className="ibx-tm-acts" role="toolbar" aria-label={t('inbox.messageActions')}>
                    <button type="button" className="btn icon ghost" aria-label={t('inbox.addReaction')} onClick={(e) => setPicker({ ts: m.ts, ...anchor(e.currentTarget) })}>
                      {smileIcon}
                    </button>
                    <button type="button" className="btn icon ghost" aria-label={t('inbox.createTaskFrom')} onClick={() => draftTask(m)}>
                      {taskIcon}
                    </button>
                    {going ? null : (
                      <button type="button" className="btn icon ghost" aria-label={t('inbox.moreActions')} aria-haspopup="menu" onClick={(e) => more(e, m.ts, m.text, m.url, canChangeMessage(m), 'message')}>
                        {I.dots}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </section>
        ) : (
          <>
            {item.kind === 'question' && item[CANVAS]?.question ? null : item.body ? (
              <div className="ibx-text">{rich(emojify(item.body), names, loose, custom)}</div>
            ) : item.kind === 'assigned' ? (
              <div className="ibx-text ibx-none">{t('inbox.noDescription')}</div>
            ) : item.kind === 'working' ? (
              <div className="ibx-text ibx-none ibx-working">{t('inbox.workingOnIt')}</div>
            ) : null}
            {imageList(item.images ?? [])}
            {item[CANVAS]?.outputs.length ? <CanvasOutputs item={item} source={source} onShow={setShown} /> : null}
            {item.kind === 'question' && item[CANVAS]?.question ? <CanvasQuestion item={item} source={source} /> : null}
          </>
        )}
        {comments.length || commentSends.length ? (
          <section className="ibx-cms" aria-label={t('inbox.comments')}>
            <h2>{t('inbox.comments')}</h2>
            {comments.map((c, i) => (
              <div key={c.gid ?? i} className={`ibx-cm ${c.gid && editing === c.gid ? 'editing' : ''}`}>
                <Avatar item={{ ...item, author: c.author, authorAvatar: c.authorAvatar }} size={20} badge={false} />
                <div className="ibx-cm-b">
                  <div className="ibx-cm-h">
                    <b>{c.author}</b>
                    <span title={new Date(c.createdAt).toLocaleString(locale(), hourOpt())}>{relativeTime(c.createdAt, Date.now())}</span>
                  </div>
                  {c.gid && editing === c.gid ? editor(c.gid, c.text) : <div className="ibx-cm-t" dir="auto"><Folded text={c.text} render={(t) => rich(t, names, loose, custom)} />{c.edited ? <span className="ibx-edited"> {t('inbox.edited')}</span> : null}</div>}
                </div>
                {item.provider === 'asana' && c.gid ? (
                  <div className="ibx-tm-acts" role="toolbar" aria-label={t('inbox.commentActions')}>
                    <button type="button" className="btn icon ghost" aria-label={t('inbox.moreActions')} aria-haspopup="menu" onClick={(e) => more(e, c.gid!, c.text, item.url, canChangeComment(c), 'comment')}>
                      {I.dots}
                    </button>
                  </div>
                ) : null}
              </div>
            ))}
            {commentSends.map(({ key, m }) => (
              <div key={`send:${key}`} className="ibx-cm">
                <Avatar item={{ ...item, author: m.author, authorAvatar: m.authorAvatar }} size={20} badge={false} />
                <div className="ibx-cm-b">
                  <div className="ibx-cm-h">
                    <b>{m.author}</b>
                    <span>{relativeTime(Number(m.ts) * 1000, Date.now())}</span>
                  </div>
                  {m.text ? <div className="ibx-cm-t" dir="auto"><Folded text={m.text} render={(t) => rich(t, names, loose, custom)} /></div> : null}
                  <SendLine send={m.send} />
                </div>
              </div>
            ))}
          </section>
        ) : null}
      </div>
      <Reply key={replyKey} item={item} source={source} thread={thread} />
      {picker ? (
        <EmojiPicker
          x={picker.x}
          y={picker.y}
          item={item}
          source={source}
          onPick={(name, image) => {
            const m = thread?.find((t) => t.ts === picker.ts);
            react(picker.ts, name, !m?.reactions?.some((r) => r.name === name && r.mine), image);
            setPicker(null);
          }}
          onClose={() => setPicker(null)}
        />
      ) : null}
      {tip && tipped ? (
        <div className={`pop ibx-rtip ${tip.below ? 'below' : ''}`} style={{ left: tip.x, top: tip.y }} role="tooltip">
          <Emoji name={tipped.name} image={tipped.image} />
          <span>{'by' in tipped ? reactedWith({ name: tipped.name, count: tipped.by.length, names: tipped.by.map((p) => p.name) }) : reactedWith(tipped)}</span>
        </div>
      ) : null}
      {shown ? <Lightbox images={shown.images.map((m) => relinked(m, fresh))} start={shown.start} onClose={() => setShown(null)} onMediaError={refreshLinks} /> : null}
      {moreAt ? <Menu x={moreAt.x} y={moreAt.y} sections={moreAt.sections} onClose={() => setMoreAt(null)} /> : null}
      {doomed ? (
        <ConfirmDelete
          what={doomed.what}
          app={APP[item.provider]}
          onCancel={() => setDoomed(null)}
          onConfirm={() => {
            setDoomed(null);
            change(doomed.message, null);
          }}
        />
      ) : null}
    </article>
  );
}

/** Asks before deleting one of your messages; Enter deletes, Esc or a click outside keeps it. */
function ConfirmDelete({ what, app, onConfirm, onCancel }: { what: string; app: string; onConfirm: () => void; onCancel: () => void }): ReactElement {
  const t = useT();
  const title = t(what === 'comment' ? 'inbox.delete.comment' : 'inbox.delete.message');
  const ok = useRef<HTMLButtonElement>(null);
  useEffect(() => ok.current?.focus(), []);
  return createPortal(
    <div
      className="ibx-confirm"
      onPointerDown={(e) => e.target === e.currentTarget && onCancel()}
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        e.stopPropagation();
        onCancel();
      }}
    >
      <div className="ibx-dialog" role="alertdialog" aria-label={title}>
        <h2>{title}</h2>
        <p>{t('inbox.delete.body', { app })}</p>
        <div className="ibx-dialog-f">
          <button type="button" className="btn ghost" onClick={onCancel}>
            {t('settings.cancel')}
          </button>
          <button ref={ok} type="button" className="btn ibx-danger" onClick={onConfirm}>
            {t('settings.delete')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** Signed media URLs per agent output, reused until a minute before they expire. */
const mediaCache = new Map<string, Promise<CanvasMedia>>();
function cachedMedia(key: string, ask: () => Promise<CanvasMedia>): Promise<CanvasMedia> {
  const hit = mediaCache.get(key);
  if (hit) return hit;
  const p = ask();
  mediaCache.set(key, p);
  p.then((m) => setTimeout(() => mediaCache.get(key) === p && mediaCache.delete(key), Math.max(0, m.expiresAt - Date.now() - 60_000)), () => mediaCache.get(key) === p && mediaCache.delete(key));
  return p;
}
export const canvasMedia = (source: IntegrationsSource, id: string, fileId: string): Promise<CanvasMedia> => cachedMedia(`${CANVAS}:${id}:${fileId}`, () => source.canvasMedia(id, fileId));

const glyphs = playerGlyphs(30);

/**
 * A soundtrack (the agent's, or a file on a Captain message): play and pause from its link, its name and the time over a
 * seek bar. The waveform fills in as it plays, so it's the progress bar too, with a thumb that drags or a click that
 * seeks; arrow keys move it five seconds. A plain bar stands in until the peaks arrive, or for a file with none.
 */
export function AudioPlayer({ name, duration, url, preview, onRetry, peaks, link }: { name: string; duration?: number; url?: string; preview?: CanvasPreview; onRetry?: () => void; peaks?: number[] | null; link?: () => Promise<string> }): ReactElement {
  const t = useT();
  const ref = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [at, setAt] = useState(0);
  const [known, setKnown] = useState(0);
  const [scrub, setScrub] = useState<number | null>(null);
  const held = useRef<number | null>(null);
  const linkNow = useRef(link);
  useEffect(() => void (linkNow.current = link));
  const keeper = useMemo(() => linkKeeper(() => linkNow.current!()), []);
  const stale = (a: HTMLAudioElement) => !!link && (a.readyState < 2 || !!a.error);
  const reach = (a: HTMLAudioElement, to: number) => {
    held.current = to;
    a.addEventListener('loadedmetadata', () => {
      a.currentTime = to;
      held.current = null;
    }, { once: true });
  };
  const reload = (a: HTMLAudioElement, u: string, from: number) => {
    a.src = u;
    if (from) reach(a, from);
    void a.play().catch(() => undefined);
  };
  const follow = (a: HTMLAudioElement) => held.current === null && setAt(a.currentTime);
  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    const tick = () => {
      if (ref.current) follow(ref.current);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing]);
  const length = known || duration || 0;
  const shown = scrub ?? at;
  const done = length ? Math.min(1, shown / length) : 0;
  const seek = (to: number) => {
    const a = ref.current;
    if (!a || !length) return;
    setAt(to);
    if (stale(a)) return void keeper.load().then((u) => reload(a, u, to), () => undefined);
    if (a.readyState >= 1) a.currentTime = to;
    else reach(a, to);
    if (a.paused) void a.play().catch(() => undefined);
  };
  const toggle = () => {
    const a = ref.current;
    if (!a) return;
    if (!a.paused) return a.pause();
    if (stale(a)) return void keeper.load().then((u) => reload(a, u, at), () => undefined);
    void a.play().catch(() => undefined);
  };
  const healed = () => {
    const a = ref.current;
    if (!a || !link || !playing) return;
    const from = a.currentTime || at;
    void keeper.heal().then((u) => u && reload(a, u, from), () => undefined);
  };
  const live = !!url && length > 0;
  const pointAt = (e: ReactPointerEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    return seekTime(e.clientX - box.left, box.width, length);
  };
  const grab = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!live || e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setScrub(pointAt(e));
  };
  const drag = (e: ReactPointerEvent<HTMLDivElement>) => scrub !== null && setScrub(pointAt(e));
  const letGo = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (scrub === null) return;
    setScrub(null);
    seek(pointAt(e));
  };
  const key = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const to = e.key === 'ArrowRight' || e.key === 'ArrowUp' ? at + SEEK_STEP : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? at - SEEK_STEP : e.key === 'Home' ? 0 : e.key === 'End' ? length : null;
    if (to === null || !live) return;
    e.preventDefault();
    seek(Math.min(length, Math.max(0, to)));
  };
  return (
    <div className="ibx-audio">
      <button type="button" className="ibx-audio-play" aria-label={t(playing ? 'inbox.audio.pause' : 'inbox.audio.play', { name })} disabled={!url} onClick={toggle}>
        <svg width="30" height="30" viewBox="0 0 30 30" aria-hidden="true">
          <path d={playing ? glyphs.pause : glyphs.play} fill="currentColor" stroke="currentColor" strokeWidth={glyphs.stroke} strokeLinejoin="round" />
        </svg>
      </button>
      {url ? <audio ref={ref} src={url} preload={duration ? 'none' : 'metadata'} onDurationChange={(e) => setKnown(Number.isFinite(e.currentTarget.duration) ? e.currentTarget.duration : 0)} onPlay={() => setPlaying(true)} onPlaying={keeper.playing} onError={healed} onPause={() => setPlaying(false)} onEnded={() => { setPlaying(false); setAt(0); }} onTimeUpdate={(e) => follow(e.currentTarget)} /> : null}
      <div className="ibx-audio-mid">
        <div className="ibx-audio-top">
          {preview === 'unavailable' ? (
            <button type="button" className="ibx-audio-name ibx-audio-retry" onClick={onRetry}>{t('inbox.preview.unavailable')}</button>
          ) : (
            <span className="ibx-audio-name" title={name}>{preview === 'preparing' ? t('inbox.preview.preparing') : name}</span>
          )}
          {length ? <span className="ibx-audio-len">{clock(shown)} / {clock(length)}</span> : null}
        </div>
        <div className={['ibx-seek', !live && 'off', scrub !== null && 'drag'].filter(Boolean).join(' ')} role="slider" tabIndex={live ? 0 : -1} aria-label={t('inbox.audio.seek', { name })} aria-valuemin={0} aria-valuemax={Math.round(length)} aria-valuenow={Math.round(shown)} aria-valuetext={t('inbox.audio.of', { at: clock(shown), length: clock(length) })} onPointerDown={grab} onPointerMove={drag} onPointerUp={letGo} onPointerCancel={() => setScrub(null)} onKeyDown={key}>
          <div className={`ibx-wave ${peaks ? '' : 'ph'}`}>
            {peaks ? peaks.map((p, i) => <i key={i} className={(i + 0.5) / peaks.length <= done ? 'on' : ''} style={{ height: `${barHeight(p) * 100}%` }} />) : <i style={{ width: `${done * 100}%` }} />}
          </div>
          {live ? <span className="ibx-seek-thumb" style={{ left: `${done * 100}%` }} /> : null}
        </div>
      </div>
    </div>
  );
}

/** The agent’s images, videos and audio for a turn; pictures and videos open in the lightbox, audio plays in place. */
export function CanvasOutputs({ item, source, onShow }: { item: InboxItem; source: IntegrationsSource; onShow: (s: Shown) => void }): ReactElement {
  const t = useT();
  const outputs = item[CANVAS]!.outputs.slice(0, 12);
  const { media, retry } = useCanvasMedia(item, outputs.map((o) => o.fileId), (id, fileId) => canvasMedia(source, id, fileId));
  const audio = outputs.findIndex((o) => o.kind === 'audio');
  const wave = useCanvasPeaks((id, fileId) => source.canvasPeaks(id, fileId), item._id, outputs[audio]?.fileId ?? '', audio >= 0 && !!previewReady(media[audio]));
  const peaks = outputs.map((_, i) => (i === audio ? wave : undefined));
  const open = async (start: number) => {
    const fresh = await Promise.all(outputs.map((o) => canvasMedia(source, item._id, o.fileId).catch(() => null)));
    const shown = outputs.map((o, i) => ({ o, m: fresh[i] })).filter(({ o, m }) => m && o.kind !== 'audio');
    const list = shown.map(({ o, m }) => (o.kind === 'video' ? { url: m!.posterUrl ?? '', video: m!.url, width: o.width, height: o.height } : { url: m!.url, width: o.width, height: o.height }));
    const at = outputs.slice(0, start).filter((o, i) => fresh[i] && o.kind !== 'audio').length;
    if (list.length) onShow({ images: list, start: Math.min(at, list.length - 1) });
    else toast(t('inbox.outputFailed', { agent: CANVAS_NAME }), false, 'error');
  };
  return (
    <div className="ibx-imgs ibx-canvas-out">
      {outputs.map((o, i) => {
        const p = media[i], m = previewReady(p);
        const original = canvasOriginal(() => canvasMedia(source, item._id, o.fileId));
        if (o.kind === 'audio') return <Downloadable key={o.fileId} name={o.name} original={original} className="dl-audio"><AudioPlayer name={o.name} duration={o.durationSeconds} url={m?.url} preview={p} onRetry={() => retry(o.fileId)} peaks={peaks[i]} /></Downloadable>;
        const still = o.kind === 'video' ? m?.posterUrl : m?.url;
        return (
          <Downloadable key={o.fileId} name={o.name} original={original} onOpen={() => void open(i)}>
          <button type="button" className={`ibx-img ${o.kind === 'video' ? 'ibx-vid' : ''}`} aria-label={p === 'unavailable' ? t('inbox.preview.retry', { name: o.name }) : t(o.kind === 'video' ? 'inbox.play' : 'inbox.view', { name: o.name })} title={o.name} disabled={p === 'preparing'} onClick={() => (p === 'unavailable' ? retry(o.fileId) : void open(i))}>
            {still ? <Pic src={still} width={o.width} height={o.height} /> : <span className="ibx-out-ph" style={o.width && o.height ? { aspectRatio: `${o.width} / ${o.height}` } : undefined}>{p === 'preparing' ? t('inbox.preview.preparing') : p === 'unavailable' ? t('inbox.preview.unavailable') : null}</span>}
            {o.kind === 'video' && m ? (
              <>
                <span className="ibx-vid-play">{playIcon}</span>
                <span className="ibx-vid-name">{o.durationSeconds ? `${clock(o.durationSeconds)} · ` : ''}{o.name}</span>
              </>
            ) : null}
          </button>
          </Downloadable>
        );
      })}
    </div>
  );
}

/** The agent’s question, answered here as you: pick an option (or write your own where allowed); secrets are masked. */
export function CanvasQuestion({ item, source }: { item: InboxItem; source: IntegrationsSource }): ReactElement {
  const t = useT();
  const a = item[CANVAS]!;
  const asks = a.question!.questions;
  const [picks, setPicks] = useState<Record<string, string[]>>({});
  const [other, setOther] = useState<Record<string, string>>({});
  const [sending, setSending] = useState(false);
  const answerOf = (q: CanvasAsk) => (other[q.id]?.trim() ? [other[q.id]!.trim()] : picks[q.id] ?? []);
  const done = asks.every((q) => answerOf(q).length);
  const send = () => {
    if (!done || sending) return;
    setSending(true);
    source.canvasAnswer(item._id, Object.fromEntries(asks.map((q) => [q.id, answerOf(q)]))).catch((e: unknown) => {
      setSending(false);
      toast(integrationError(e), false, 'error');
    });
  };
  if (a.answeredAt)
    return (
      <section className="ibx-ask done" aria-label={t('inbox.ask.yours')}>
        {asks.map((q) => (
          <div key={q.id} className="ibx-ask-q">
            <p>{q.question}</p>
            <span className="ibx-ask-a">{q.isSecret ? '••••••' : (a.answers?.[q.id] ?? []).join(', ') || '—'}</span>
          </div>
        ))}
        <span className="ibx-ask-sent">{t('inbox.ask.answered', { when: relativeTime(a.answeredAt, Date.now()) })}</span>
      </section>
    );
  return (
    <section className="ibx-ask" aria-label={t('inbox.ask.question', { agent: CANVAS_NAME })}>
      {asks.map((q) => (
        <div key={q.id} className="ibx-ask-q">
          {q.header ? <b>{q.header}</b> : null}
          <p>{q.question}</p>
          {q.options?.length ? (
            <div className="ibx-ask-opts" role="radiogroup" aria-label={q.question}>
              {q.options.map((o) => {
                const on = !other[q.id]?.trim() && picks[q.id]?.[0] === o.label;
                return (
                  <button key={o.label} type="button" role="radio" aria-checked={on} className={on ? 'on' : ''} title={o.description} disabled={sending} onClick={() => (setPicks((p) => ({ ...p, [q.id]: [o.label] })), setOther((x) => ({ ...x, [q.id]: '' })))}>
                    {o.label}
                    {o.description ? <span>{o.description}</span> : null}
                  </button>
                );
              })}
            </div>
          ) : null}
          {!q.options?.length || q.isOther ? (
            <input
              type={q.isSecret ? 'password' : 'text'}
              autoComplete="off"
              placeholder={t(q.options?.length ? 'inbox.ask.else' : q.isSecret ? 'inbox.ask.secret' : 'inbox.ask.yours')}
              value={other[q.id] ?? ''}
              disabled={sending}
              onChange={(e) => setOther((x) => ({ ...x, [q.id]: e.target.value }))}
              onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), send())}
            />
          ) : null}
        </div>
      ))}
      <div className="ibx-ask-foot">
        <button type="button" className="btn pri" disabled={!done || sending} onClick={send}>
          {t(sending ? 'inbox.ask.sending' : 'inbox.ask.send')}
        </button>
      </div>
    </section>
  );
}

/** Where a popover opens from a button: below it, kept on screen. */
const anchor = (el: Element) => {
  const r = el.getBoundingClientRect();
  return { x: Math.min(r.left, window.innerWidth - 316), y: r.bottom + 6 > window.innerHeight - 300 ? Math.max(8, r.top - 306) : r.bottom + 6 };
};

/** The reaction list after adding or removing yours, before Slack confirms. */
function toggled(list: Reaction[], name: string, on: boolean, image?: string): Reaction[] {
  const have = list.find((r) => r.name === name);
  if (on && !have) return [...list, image ? { name, count: 1, mine: true, image } : { name, count: 1, mine: true }];
  return list
    .map((r) => (r.name !== name ? r : { ...r, mine: on, count: r.count + (on === !!r.mine ? 0 : on ? 1 : -1) }))
    .filter((r) => r.count > 0);
}

const fileSize = (n: number) => (n < 1e6 ? `${formatNumber(Math.max(1, Math.round(n / 1e3)), locale())} KB` : `${formatNumber(Number((n / 1e6).toFixed(n < 1e7 ? 1 : 0)), locale())} MB`);

function Emoji({ name, image }: { name: string; image?: string }): ReactElement {
  const char = emojiChar(name);
  if (char) return <span className="emo">{char}</span>;
  return image ? <img className="emo" src={image} alt={`:${name}:`} /> : <span className="emo txt">:{name}:</span>;
}

/** Custom emoji per connection, fetched once. */
const customCache = new Map<string, Promise<Record<string, string>>>();

const loadCustom = (item: InboxItem, source: IntegrationsSource): Promise<Record<string, string>> => {
  let list = customCache.get(item.connectionId);
  if (!list) {
    list = source.emoji(item._id);
    customCache.set(item.connectionId, list);
    list.catch(() => customCache.delete(item.connectionId));
  }
  return list;
};

/** A Slack item's custom emoji, so :rocket-intensifies: in a message shows as the image. */
function useCustomEmoji(item: InboxItem, source: IntegrationsSource): Record<string, string> {
  const [custom, setCustom] = useState<Record<string, string>>({});
  useEffect(() => {
    if (item.provider !== 'slack') return;
    let live = true;
    loadCustom(item, source).then((e) => live && setCustom(e), () => undefined);
    return () => {
      live = false;
    };
  }, [item.connectionId]);
  return custom;
}

/** Search and pick a reaction: quick picks first, then every emoji (and the workspace's custom ones) as you type. */
function EmojiPicker({ x, y, item, source, label, onPick, onClose }: { x: number; y: number; item: InboxItem; source: IntegrationsSource; label?: string; onPick: (name: string, image?: string) => void; onClose: () => void }): ReactElement {
  const t = useT();
  const [q, setQ] = useState('');
  const [at, setAt] = useState(0);
  const [custom, setCustom] = useState<Record<string, string>>({});
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (item.provider === 'slack') loadCustom(item, source).then(setCustom, () => undefined);
    const outside = (e: PointerEvent) => !root.current?.contains(e.target as Node) && onClose();
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, []);
  const sections = q.trim() ? [{ label: undefined, items: searchEmoji(q, custom, 96) }] : pickerSections(custom);
  const results = sections.flatMap((x) => x.items);
  const pick = (i: number) => results[i] && onPick(results[i]!.name, results[i]!.image);
  return createPortal(
    <div ref={root} className="pop ibx-emoji" style={{ left: x, top: y }} role="dialog" aria-label={label ?? t('inbox.addReaction')}>
      <input
        autoFocus
        placeholder={t('inbox.emoji.search')}
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          setAt(0);
        }}
        onKeyDown={(e) => {
          const cols = 8;
          const go = ({ ArrowRight: 1, ArrowLeft: -1, ArrowDown: cols, ArrowUp: -cols } as Record<string, number>)[e.key];
          if (go) {
            e.preventDefault();
            setAt((a) => Math.min(results.length - 1, Math.max(0, a + go)));
          } else if (e.key === 'Enter') {
            e.preventDefault();
            pick(at);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            onClose();
          }
        }}
      />
      <div className="ibx-emoji-grid" role="listbox">
        {sections.map((x, si) => {
          const from = sections.slice(0, si).reduce((n, y) => n + y.items.length, 0);
          return [
            x.label ? <div key={x.label} className="ibx-emoji-label">{t(x.label)}</div> : null,
            ...x.items.map((r, j) => (
              <button key={r.name} type="button" role="option" aria-selected={from + j === at} aria-label={r.name} className={from + j === at ? 'on' : ''} onMouseMove={() => setAt(from + j)} onClick={() => pick(from + j)}>
                {r.char ? <span className="emo">{r.char}</span> : <img className="emo" src={r.image} alt="" loading="lazy" />}
              </button>
            )),
          ];
        })}
        {results.length ? null : <div className="ibx-emoji-none">{t('inbox.emoji.none')}</div>}
      </div>
      <div className="ibx-emoji-name">{results[at] ? `:${results[at]!.name}:` : '\u00a0'}</div>
    </div>,
    document.body,
  );
}

/** People who can be @mentioned, fetched once per connection. */
const peopleCache = new Map<string, Promise<Person[]>>();
const MENTION = /(^|[\s(])@([^\s@]{0,30})$/;
const EMOJI_QUERY = /(^|[\s(]):([a-z0-9_+'-]{2,30})$/i;

/**
 * Replies as you: in the Slack thread, or as a comment on the Asana task. Enter sends, ⇧Enter adds a line.
 * Typing @ suggests Slack people or Asana members; picked names go out as real mentions. Typing :wa suggests
 * emoji (the workspace's custom ones too on Slack), and the smiley button opens the full picker.
 */
/** Editing one of your messages in place: the same composer, prefilled; Enter saves, Esc cancels. */
export interface EditDraft { text: string; onSave: (text: string, mentions: Mention[]) => void; onCancel: () => void }

/** What Edit on a reply that didn't go puts back in the box. */
interface ReplyParts { body: string; files: LocalFile[]; picked: Mention[]; ups: Upload[] }

/**
 * A Slack reply or Asana comment is drawn in its conversation the moment you send it, from the shared reply outbox
 * (shared/replies), so it keeps going, and keeps Retry if it fails, after you move to another item. An agent reply
 * goes to the server's outbox, which its chat draws (`sends`).
 */
export function Reply({ item, source, thread = null, mine, edit, sends, restore, onRestored }: { item: InboxItem; source: IntegrationsSource; thread?: ThreadMessage[] | null; mine?: readonly string[]; edit?: EditDraft; sends?: readonly ChatSend[]; restore?: CanvasSend | null; onRestored?: () => void }): ReactElement {
  const t = useT();
  /** The conversation's draft (drafts.ts) holds the text, mentions and attachments; editing a sent message keeps its own. */
  const draft = edit ? `~edit:${draftKey(item)}` : draftKey(item), saved = useDraft(drafts, draft);
  const [editText, setEditText] = useState(edit?.text ?? '');
  const [editPicked, setEditPicked] = useState<Mention[]>(() => (edit ? mentionable(thread, []).filter((p) => edit.text.includes(`@${p.name}`)) : []));
  const text = edit ? editText : saved.text, picked: Mention[] = edit ? editPicked : saved.picked;
  const setText = edit ? setEditText : (v: SetStateAction<string>) => drafts.set(draft, 'text', v);
  const setPicked = edit ? setEditPicked : (v: SetStateAction<Mention[]>) => drafts.set(draft, 'picked', v);
  const draftFocus = useDraftFocus(draftSync, draft);
  const [query, setQuery] = useState<{ start: number; q: string } | null>(null);
  const [people, setPeople] = useState<Person[]>([]);
  const [at, setAt] = useState(0);
  const [emo, setEmo] = useState<{ start: number; q: string } | null>(null);
  const [custom, setCustom] = useState<Record<string, string>>({});
  const [emojiAt, setEmojiAt] = useState<{ x: number; y: number } | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  useKeepCaret(box, draft, text);
  useEffect(() => {
    const el = box.current;
    if (!edit || !el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  const mirror = useRef<HTMLDivElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const tags = useChannelTags(box, text, setText, item.provider !== 'asana');
  const dictation = useDictation(box, text, setText), voicePhase = dictation.voice.state.phase, listening = voicePhase !== 'idle' && voicePhase !== 'error';
  const [files, setFiles] = useDraftFiles(draft);
  const [viewing, setViewing] = useState<number | null>(null);
  const canvas = item.provider === CANVAS;
  /** An agent reply's attachments upload as soon as they're attached; Slack and Asana files upload on send. */
  const ups = useUploads(CANVAS, source, draft);
  const attach = (list: FileList | File[]) => {
    if (canvas) {
      ups.add(list);
      box.current?.focus();
      return;
    }
    const add = [...list].slice(0, 10 - files.length);
    const big = add.find((f) => f.size > 25 * 1024 * 1024);
    if (big) toast(t('inbox.reply.tooBig', { name: big.name }), false, 'error');
    setFiles((cur) => [...cur, ...add.filter((f) => f !== big).map(localFile)]);
    box.current?.focus();
  };
  useDropInto(edit ? null : attach);
  const shown = mine ?? myTexts(item, thread);
  const self = useIntegrations().connections.find((c) => c._id === item.connectionId)?.me;
  const q = query?.q.toLowerCase() ?? '';
  const all = useMemo(() => mentionable(thread, people), [thread, people]);
  const matches = query ? all.filter((p) => p.name.toLowerCase().startsWith(q) || p.name.toLowerCase().split(/\s+/).some((w) => w.startsWith(q))).sort((a, b) => Number(b.name === item.author) - Number(a.name === item.author)).slice(0, 6) : [];
  const emoMatches = emo ? searchEmoji(emo.q, custom, 8) : [];
  const watch = (value: string, caret: number) => {
    const m = MENTION.exec(value.slice(0, caret)), e = EMOJI_QUERY.exec(value.slice(0, caret));
    setQuery(m ? { start: caret - m[2]!.length - 1, q: m[2]! } : null);
    setEmo(e ? { start: caret - e[2]!.length - 1, q: e[2]! } : null);
    setAt(0);
    if (e && item.provider === 'slack') loadCustom(item, source).then(setCustom, () => undefined);
    if (!m || item.provider === CANVAS) return;
    let list = peopleCache.get(item.connectionId);
    if (!list) {
      list = source.people(item._id);
      peopleCache.set(item.connectionId, list);
      list.catch(() => peopleCache.delete(item.connectionId));
    }
    list.then(setPeople, (e: unknown) => toast(integrationError(e), false, 'error'));
  };
  /**
   * Replaces the text from `start` to the caret (or the selection's end) with `word` and a space, leaving the caret
   * after it. No space when one already follows, and a space typed straight after the added one is dropped.
   */
  const autoSpace = useRef<number | null>(null);
  const insertAt = (start: number, word: string) => {
    const el = box.current;
    if (!el) return;
    const before = text.slice(0, start), after = text.slice(Math.max(start, el.selectionEnd));
    const insert = /^\s/.test(after) ? word : `${word} `;
    autoSpace.current = insert === word ? null : before.length + insert.length;
    setText(before + insert + after);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(before.length + insert.length, before.length + insert.length);
    });
  };
  const choose = (p: Person) => {
    if (!query) return;
    insertAt(query.start, `@${p.name}`);
    setPicked((list) => [...list.filter((x) => x.id !== p.id), { id: p.id, name: p.name }]);
    setQuery(null);
  };
  const emojiText = (name: string) => emojiChar(name) ?? `:${name}:`;
  const chooseEmoji = (name: string) => {
    if (!emo) return;
    insertAt(emo.start, emojiText(name));
    setEmo(null);
  };
  useAutoGrow(box, text);
  const attempt = useRef<{ text: string; id: string } | null>(null);
  /** An agent reply refused because its canvas is in an older workspace: the text to continue in a new chat, with one start id. */
  const [gone, setGone] = useState<{ text: string; requestId: string; busy?: boolean; error?: string } | null>(null);
  const continueChat = () => {
    if (!gone || gone.busy) return;
    const ready = continueArgs(text.trim() || gone.text, gone.requestId, item.context);
    if ('error' in ready) return setGone({ ...gone, error: ready.error });
    setGone({ ...gone, busy: true, error: undefined });
    source.startChat(ready.args).then(
      (r) => {
        if (!r.ok) return setGone((g) => g && { ...g, busy: false, error: r.failure.message });
        setGone(null);
        setText('');
        openAgents(r.key);
      },
      (e: unknown) => setGone((g) => g && { ...g, busy: false, error: integrationError(e) }),
    );
  };
  const upload = async (f: File) => {
    const res = await fetch(await source.uploadUrl(), { method: 'POST', headers: { 'Content-Type': f.type || 'application/octet-stream' }, body: f });
    if (!res.ok) throw new Error(t('inbox.reply.notUploaded', { name: f.name }));
    return { storageId: (await res.json()).storageId as string, name: f.name };
  };
  /**
   * A reply of yours back in the box: Edit on one in the outbox, or one refused because its chat is gone, which then
   * offers a new chat. Its attachments come back as uploaded chips. It leaves the outbox, so it isn't drawn twice.
   */
  const handled = useRef(new Set<string>());
  useEffect(() => {
    const back = restore ?? sends?.find((s) => s.row.state === 'failed' && goneChat(s.row.code, s.row.error ?? '') && !handled.current.has(s.key))?.row;
    if (!back) return;
    handled.current.add(back.requestId);
    void source.dropCanvas(back.requestId).catch(() => undefined);
    const restored = tags.restore(back.text);
    setText((cur) => cur || restored);
    ups.set((cur) => [...outboxUploads(back), ...cur]);
    if (!restore) setGone({ text: back.text, requestId: newRequestId() });
    onRestored?.();
    box.current?.focus();
  }, [restore, sends]);
  /** Edit on a reply that didn't go: its text, mentions and attachments come back into the box. */
  const back = useReplyRestore(item._id);
  useEffect(() => {
    if (edit || canvas) return;
    const parts = takeReplyRestore(item._id) as ReplyParts | undefined;
    if (!parts) return;
    const restored = tags.restore(parts.body);
    setText((cur) => cur || restored);
    setPicked((cur) => (cur.length ? cur : parts.picked));
    setFiles((cur) => [...parts.files, ...cur]);
    ups.set((cur) => [...parts.ups, ...cur]);
    box.current?.focus();
  }, [back]);
  const send = () => {
    const typed = text.trim(), body = tags.encode(typed);
    if (edit) return body && edit.onSave(body, picked.filter((p) => body.includes(`@${p.name}`)));
    if (!body && !files.length && !ups.list.length) return;
    const block = canvas && ups.list.length ? uploadsBlock(ups.list) ?? (body ? null : t('inbox.reply.needsText')) : null;
    if (block) return toast(block, false, 'error');
    const attachments = canvas ? canvasFiles(ups.list) : [];
    if (canvas) {
      const attemptKey = [body, ...attachments.map((a) => a.uploadId)].join('\n');
      if (attempt.current?.text !== attemptKey) attempt.current = { text: attemptKey, id: crypto.randomUUID() };
      const sent = ups.list, requestId = attempt.current.id, chat = chatKeyOf(item);
      if (chat) rememberMedia(chat, body, sent.flatMap((u) => sentLocal(u) ?? []));
      sent.forEach((u) => keepPreview(ups.previews[u.id]));
      setText('');
      setPicked([]);
      tags.clear();
      ups.set([]);
      sendCanvasFrom(source, item, body, requestId, outboxFiles(sent)).then(
        () => {
          if (attempt.current?.id === requestId) attempt.current = null;
        },
        (e: unknown) => {
          setText((cur) => cur || typed);
          ups.set((cur) => [...sent, ...cur]);
          toast(integrationError(e), false, 'error');
        },
      );
      return;
    }
    const slack = item.provider === 'slack';
    const me = slack ? replyAuthor(thread, self) : item.comments?.findLast((c) => c.mine);
    const parts: ReplyParts = { body, files, picked, ups: ups.list };
    const mentioned = picked.filter((p) => typed.includes(`@${p.name}`)), quick = slack && !files.length;
    const drawn: ThreadMessage = {
      ts: String(Date.now() / 1000),
      author: me?.author ?? t('inbox.you'),
      authorAvatar: me?.authorAvatar,
      text: typed,
      files: files.length + parts.ups.length,
      mine: true,
      attachments: [
        ...files.map((f, i): Attachment => ({ id: `local-${i}`, name: f.file.name, kind: f.preview ? 'image' : 'file', thumb: f.preview, full: f.preview, size: f.file.size })),
        ...parts.ups.map((u): Attachment => {
          const url = ups.previews[u.id];
          if (u.type.startsWith('video/')) return { id: `local-${u.id}`, name: u.name, kind: 'video', thumb: url, stream: url, size: u.bytes };
          return u.type.startsWith('image/') ? { id: `local-${u.id}`, name: u.name, kind: 'image', thumb: url, full: url, size: u.bytes } : { id: `local-${u.id}`, name: u.name, kind: 'file', size: u.bytes };
        }),
      ],
    };
    parts.ups.forEach((u) => keepPreview(ups.previews[u.id]));
    setText('');
    setPicked([]);
    tags.clear();
    setFiles([]);
    ups.set([]);
    const requestId = crypto.randomUUID();
    void sendReply({ key: requestId, itemId: item._id, drawn, body, before: sentCopies(shown, body) }, parts, async () => source.reply(item._id, body, mentioned, await Promise.all(parts.files.map((f) => upload(f.file))), requestId, attachments, quick), quick);
  };
  const placeholder = item.provider === CANVAS ? t('inbox.reply.messageTo', { name: CANVAS_NAME }) : item.provider === 'asana' ? t('inbox.reply.commentOnTask') : item.kind === 'dm' ? (item.context === 'Group message' ? t('inbox.reply.messageGroup') : t('inbox.reply.messageTo', { name: item.author })) : t('inbox.reply.inThread');
  return (
    <div
      className={`ibx-reply ${edit ? 'ibx-edit' : ''}`}
      onDragOver={(e) => !edit && dragsFiles(e) && e.preventDefault()}
      onDrop={(e) => {
        if (edit || !e.dataTransfer.files.length) return;
        e.preventDefault();
        attach(e.dataTransfer.files);
      }}
    >
      {matches.length ? (
        <div className="pop ibx-mention" role="listbox" aria-label={t('inbox.reply.mention')}>
          {matches.map((p, i) => (
            <button key={p.id} type="button" role="option" aria-selected={i === at} className={`opt ${i === at ? 'on' : ''}`} onMouseMove={() => setAt(i)} onMouseDown={(e) => (e.preventDefault(), choose(p))}>
              <Avatar item={{ ...item, author: p.name, authorAvatar: p.avatar }} size={18} badge={false} />
              <span className="lab">{p.name}</span>
            </button>
          ))}
        </div>
      ) : emoMatches.length ? (
        <div className="pop ibx-mention" role="listbox" aria-label={t('inbox.emoji.title')}>
          {emoMatches.map((r, i) => (
            <button key={r.name} type="button" role="option" aria-selected={i === at} className={`opt ${i === at ? 'on' : ''}`} onMouseMove={() => setAt(i)} onMouseDown={(e) => (e.preventDefault(), chooseEmoji(r.name))}>
              {r.char ? <span className="emo">{r.char}</span> : <img className="emo" src={r.image} alt="" />}
              <span className="lab">:{r.name}:</span>
            </button>
          ))}
        </div>
      ) : null}
      <div className="ibx-reply-main">
      {gone ? (
        <div className="ibx-gone" role="alert">
          <span>{gone.error ?? t('inbox.reply.goneChat', { agent: CANVAS_NAME })}</span>
          <button type="button" className="btn" disabled={gone.busy} onClick={continueChat}>{t(gone.busy ? 'inbox.reply.starting' : 'inbox.reply.continue')}</button>
          <button type="button" className="btn ghost" disabled={gone.busy} onClick={() => setGone(null)}>{t('inbox.reply.dismiss')}</button>
        </div>
      ) : null}
      <UploadChips up={ups} />
      {files.length ? (
        <div className="ibx-atts">
          {files.map((f, i) => (
            <span key={f.id} className={`ibx-att ${f.preview ? 'pic' : ''}`}>
              {f.preview ? <img src={f.preview} alt={f.file.name} title={t('inbox.reply.clickToView')} onClick={() => setViewing(i)} /> : <>{fileIcon}<span className="lab">{f.file.name}</span></>}
              <button type="button" aria-label={t('inbox.reply.remove', { name: f.file.name })} onClick={() => (setFiles((cur) => cur.filter((x) => x.id !== f.id)), forgetFile(f.id))}>
                {I.x}
              </button>
            </span>
          ))}
        </div>
      ) : null}
      <ChannelPicker tags={tags} />
      <div className="ibx-ta" onFocus={tags.on ? tags.wanted : undefined}>
      <div className="ibx-ta-mirror" ref={mirror} dir="auto" aria-hidden="true">
        {text ? chipRuns(text, tags.picked, (t) => mentionRuns(t, picked.map((p) => p.name), false).map((r, i) => (r.mention ? <b key={i} className="ibx-at">{r.text}</b> : r.text))) : <span className="ibx-ta-hint">{placeholder}</span>}
        {'\u200b'}
      </div>
      <textarea
        ref={box}
        dir="auto"
        rows={item.provider === CANVAS ? 1 : 3}
        onScroll={(e) => mirror.current && (mirror.current.scrollTop = e.currentTarget.scrollTop)}
        onPaste={(e) => {
          if (edit || !e.clipboardData.files.length) return;
          e.preventDefault();
          attach(e.clipboardData.files);
        }}
        value={text}
        {...draftFocus}
        aria-label={t(edit ? 'inbox.editMessage' : item.provider === 'asana' ? 'inbox.reply.comment' : 'inbox.reply.reply')}
        placeholder={placeholder}
        onChange={(e) => {
          setText(e.target.value);
          watch(e.target.value, e.target.selectionStart);
          tags.watch(e.target.value, e.target.selectionStart);
        }}
        onKeyDown={(e) => {
          if (!edit && dictation.onKey(e)) return;
          if (tags.onKey(e)) return;
          const spaced = autoSpace.current;
          autoSpace.current = null;
          if (e.key === ' ' && spaced === e.currentTarget.selectionStart && spaced === e.currentTarget.selectionEnd) return e.preventDefault();
          const n = matches.length || emoMatches.length;
          if (n) {
            const take = () => (matches.length ? choose(matches[at]!) : chooseEmoji(emoMatches[at]!.name));
            const pick = ({ ArrowDown: () => setAt((at + 1) % n), ArrowUp: () => setAt((at - 1 + n) % n), Enter: take, Tab: take, Escape: () => (setQuery(null), setEmo(null)) } as Record<string, () => void>)[e.key];
            if (pick) {
              e.preventDefault();
              return pick();
            }
          }
          if (e.key === 'Escape') return edit ? (e.preventDefault(), e.stopPropagation(), edit.onCancel()) : e.currentTarget.blur();
          if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
          e.preventDefault();
          send();
        }}
      />
      </div>
      {edit ? null : <VoiceStrip voice={dictation.voice} />}
      </div>
      {voicePhase === 'recording' ? null : <button type="button" className="ibx-clip" aria-label={t('inbox.emoji.add')} title={t('inbox.emoji.title')} onMouseDown={(e) => e.preventDefault()} onClick={(e) => setEmojiAt(emojiAt ? null : anchor(e.currentTarget))}>
        {smileIcon}
      </button>}
      {emojiAt ? (
        <EmojiPicker
          x={emojiAt.x}
          y={emojiAt.y}
          item={item}
          source={source}
          label={t('inbox.emoji.add')}
          onPick={(name) => {
            const el = box.current;
            insertAt(el ? el.selectionStart : text.length, emojiText(name));
            setEmojiAt(null);
          }}
          onClose={() => {
            setEmojiAt(null);
            box.current?.focus();
          }}
        />
      ) : null}
      {viewing !== null && files[viewing]?.preview ? (
        <Lightbox images={files.filter((f) => f.preview).map((f) => ({ url: f.preview! }))} start={files.slice(0, viewing).filter((f) => f.preview).length} onClose={() => setViewing(null)} />
      ) : null}
      <input ref={picker} type="file" multiple hidden accept={canvas ? UPLOAD_ACCEPT[CANVAS] : undefined} onChange={(e) => (e.target.files && attach(e.target.files), (e.target.value = ''))} />
      {edit ? (
        <div className="ibx-edit-f">
          <span className="ibx-edit-hint">{t('inbox.reply.editHint')}</span>
          <button type="button" className="btn ghost" onClick={edit.onCancel}>
            {t('settings.cancel')}
          </button>
          <button type="button" className="btn pri" disabled={!text.trim()} onClick={send}>
            {t('settings.save')}
          </button>
        </div>
      ) : voicePhase === 'recording' ? null : (
        <>
          <button type="button" className="ibx-clip" aria-label={t(canvas ? 'inbox.reply.attachAgent' : 'inbox.reply.attachFiles')} title={canvas ? t('inbox.reply.attachAgentTip', { limits: UPLOAD_LIMITS[CANVAS] }) : undefined} disabled={files.length + ups.list.length >= 10} onClick={() => picker.current?.click()}>
            {clipIcon}
          </button>
          <MicButton voice={dictation.voice} onListen={dictation.listen} />
          <button type="button" className="ibx-send" aria-label={t('inbox.reply.send')} title={(canvas && ups.list.length ? uploadsBlock(ups.list) : null) ?? undefined} disabled={(!text.trim() && !files.length) || listening || (canvas && !!uploadsBlock(ups.list))} onClick={send}>
            {sendIcon}
          </button>
        </>
      )}
    </div>
  );
}

/** A video in the lightbox. */
function LightboxVideo({ media, onError }: { media: Media; onError?: () => void }): ReactElement {
  return <video className="lbx-img lbx-video" src={media.video} poster={media.url || undefined} controls autoPlay playsInline onError={onError} />;
}

/** The frosted bar along the lightbox's foot: the picture's full title, and its file name under it when that differs. */
export function LightboxName({ media }: { media: Pick<Media, 'title' | 'caption' | 'name'> }): ReactElement | null {
  const label = mediaLabel(media);
  if (!label) return null;
  return (
    <div className="lbx-name" dir="auto">
      <p className="lbx-title">{label.title}</p>
      {label.name ? <p className="lbx-file">{label.name}</p> : null}
    </div>
  );
}

/**
 * Full-size images over the app: click or pinch to zoom, drag or scroll to pan, ←/→ between images, Esc closes. A picture
 * has a hairline edge so a dark one on the dark backdrop still shows where it ends; one that doesn't load says so, and
 * tells `onMediaError` so signed links can be fetched again; a fresh link for the picture shows it again.
 */
export function Lightbox({ images, start, onClose, onMediaError }: { images: Media[]; start: number; onClose: () => void; onMediaError?: () => void }): ReactElement {
  const t = useT();
  const [index, setIndex] = useState(start);
  const [view, setView] = useState({ s: 1, x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const [failed, setFailed] = useState<number | null>(null);
  const [attempt, setAttempt] = useState(0);
  const img = images[index]!;
  useEffect(() => setView({ s: 1, x: 0, y: 0 }), [index]);
  useEffect(() => setFailed(null), [img.url]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const go = ({
        Escape: onClose,
        ArrowLeft: () => setIndex((i) => Math.max(0, i - 1)),
        ArrowRight: () => setIndex((i) => Math.min(images.length - 1, i + 1)),
      } as Record<string, () => void>)[e.key];
      if (!go) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      go();
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [images.length, onClose]);
  const zoomAt = (cx: number, cy: number, next: (s: number) => number) =>
    setView((v) => {
      const s = Math.min(8, Math.max(1, next(v.s)));
      if (s === 1) return { s: 1, x: 0, y: 0 };
      const dx = cx - window.innerWidth / 2, dy = cy - window.innerHeight / 2;
      return { s, x: dx - ((dx - v.x) * s) / v.s, y: dy - ((dy - v.y) * s) / v.s };
    });
  return createPortal(
    <div
      className="lbx"
      role="dialog"
      aria-label={t('inbox.lightbox.image')}
      onClick={(e) => e.target === e.currentTarget && onClose()}
      onWheel={(e) => {
        if (e.ctrlKey || e.metaKey) zoomAt(e.clientX, e.clientY, (s) => s * Math.exp(-e.deltaY * 0.01));
        else if (view.s > 1) setView((v) => ({ ...v, x: v.x - e.deltaX, y: v.y - e.deltaY }));
      }}
    >
      {img.video ? (
        <LightboxVideo key={index} media={img} onError={onMediaError} />
      ) : failed === index ? (
        <div className="lbx-img lbx-note" role="alert">
          {t('inbox.lightbox.failed')}
          <button type="button" className="lbx-btn" onClick={() => (setFailed(null), setAttempt(attempt + 1))}>
            {t('inbox.lightbox.tryAgain')}
          </button>
        </div>
      ) : (
        <img
          key={`${index}:${attempt}`}
          src={img.url}
          onError={() => {
            setFailed(index);
            onMediaError?.();
          }}
          alt=""
          draggable={false}
          className={`lbx-img ${dragging ? 'drag' : ''}`}
          style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.s})`, cursor: view.s > 1 ? (dragging ? 'grabbing' : 'grab') : 'zoom-in' }}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            drag.current = { x: e.clientX, y: e.clientY, moved: false };
          }}
          onPointerMove={(e) => {
            const d = drag.current;
            if (!d || view.s === 1) return;
            if (!d.moved && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 3) return;
            d.moved = true;
            setDragging(true);
            setView((v) => ({ ...v, x: v.x + e.clientX - d.x, y: v.y + e.clientY - d.y }));
            d.x = e.clientX;
            d.y = e.clientY;
          }}
          onPointerUp={(e) => {
            const d = drag.current;
            drag.current = null;
            setDragging(false);
            if (d && !d.moved) zoomAt(e.clientX, e.clientY, (s) => (s > 1 ? 1 : 2.5));
          }}
        />
      )}
      <LightboxName media={img} />
      <div className="lbx-bar">
        {images.length > 1 ? <span className="lbx-count">{index + 1} / {images.length}</span> : null}
        {img.link || /^https?:/i.test(img.url) ? (
          <button type="button" className="lbx-btn" onClick={() => openExternal(img.link ?? img.url)}>
            {t(img.link ? 'inbox.lightbox.openInSlack' : 'inbox.lightbox.openOriginal')}
          </button>
        ) : null}
        <button type="button" className="lbx-btn icon" aria-label={t('inbox.lightbox.close')} onClick={onClose}>
          {I.x}
        </button>
      </div>
      {index > 0 ? (
        <button type="button" className="lbx-nav prev" aria-label={t('inbox.lightbox.previous')} onClick={() => setIndex(index - 1)}>
          {I.left}
        </button>
      ) : null}
      {index < images.length - 1 ? (
        <button type="button" className="lbx-nav next" aria-label={t('inbox.lightbox.next')} onClick={() => setIndex(index + 1)}>
          {I.right}
        </button>
      ) : null}
    </div>,
    document.body,
  );
}

export function Menu({ x, y, sections, onClose, className = '' }: { x: number; y: number; sections: Action[][]; onClose: () => void; className?: string }): ReactElement {
  const t = useT();
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  const [at, setAt] = useState(-1);
  const actions = sections.flat();
  const sub = useSubmenu({ box, picker: (i) => actions[i]?.submenu, setAt, done: onClose });
  useLayoutEffect(() => {
    const r = box.current?.getBoundingClientRect();
    if (r) setPos({ left: Math.max(8, Math.min(x, window.innerWidth - r.width - 8)), top: Math.max(8, Math.min(y, window.innerHeight - r.height - 8)) });
  }, [x, y]);
  const choose = (i: number) => {
    const a = actions[i];
    if (!a) return;
    if (a.submenu) return sub.open(i);
    onClose();
    a.run();
  };
  useEffect(() => {
    const away = (e: PointerEvent) => !box.current?.contains(e.target as Node) && !inSubmenu(e.target) && onClose();
    const key = (e: KeyboardEvent) => {
      if (inSubmenu(e.target)) return;
      e.stopImmediatePropagation();
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        sub.close();
        setAt((a) => (a + (e.key === 'ArrowDown' ? 1 : a < 0 ? actions.length : -1) + actions.length) % actions.length);
      } else if (e.key === 'ArrowRight' && sub.has(at)) {
        e.preventDefault();
        sub.open(at);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        choose(at);
      } else if (e.key === 'Escape' || e.key === 'Tab') {
        e.preventDefault();
        onClose();
      } else {
        const i = actions.findIndex((a) => a.keys.at(-1)?.toLowerCase() === e.key.toLowerCase());
        if (i >= 0) {
          e.preventDefault();
          choose(i);
        }
      }
    };
    document.addEventListener('pointerdown', away, true);
    document.addEventListener('keydown', key, true);
    window.addEventListener('blur', onClose);
    return () => {
      document.removeEventListener('pointerdown', away, true);
      document.removeEventListener('keydown', key, true);
      window.removeEventListener('blur', onClose);
    };
  });
  let n = -1;
  return createPortal(
    <>
    <div ref={box} className={`pop ctxm ibx-menu ${className}`} role="menu" style={pos} onContextMenu={(e) => e.preventDefault()} {...sub.menu}>
      {sections.map((s, si) => (
        <div key={si} className="ctx-sec">
          {s.map((a) => {
            const i = ++n;
            return (
              <button key={a.label} type="button" role="menuitem" className={`opt ${i === at ? 'on' : ''}`} {...sub.item(i)} onMouseLeave={() => sub.shown === null && setAt(-1)} onClick={() => choose(i)}>
                <span className="ci">{a.icon}</span>
                <span className="lab">{a.label}</span>
                <span className="keys">
                  {a.keys.map((k) => (
                    <kbd key={k}>{keyCap(k)}</kbd>
                  ))}
                  {a.checked ? <span className="ctx-check" aria-label={t('inbox.current')}>{I.check}</span> : null}
                </span>
                {a.submenu ? subArrow : null}
              </button>
            );
          })}
        </div>
      ))}
    </div>
    {sub.card}
    </>,
    document.body,
  );
}
