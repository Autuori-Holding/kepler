import { liveQuery } from './splitBridge';
import { EditorContent, ReactNodeViewRenderer, useEditor, type Editor } from '@tiptap/react';
import { getSchema } from '@tiptap/core';
import { createPortal } from 'react-dom';
import { exitSuggestion } from '@tiptap/suggestion';
import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactElement, type ReactNode } from 'react';
import { documentTitle, MAX_DOCUMENT_TITLE, parseDocument, type DocumentMatch, type DocumentSummary, type FolderSummary } from '../../shared/documentContent';
import { formatDate, since } from '../../shared/documentDates';
import { DOCUMENT_ORDERS, folderPath, folderTree, orderedDocuments, parentPages, reordered, type DocumentOrder } from '../../shared/folders';
import { cardGroups, folderColour, gridLayout, gridMove, lineOf, PAPER_WIDTH, visibleLines } from '../../shared/documentGrid';
import { Paper, SubPageCard, SubPages } from './DocumentCards';
import { useHeads } from '../../shared/documentHeads';
import { DocumentAutosave, type DocumentDraft } from '../../shared/documentAutosave';
import { BLOCK_COMMANDS, documentExtensions, mentionKey, mentionText, selectionTask, showVersion, slashKey, versionTr, type MentionState, type SlashState } from './documentEditor';
import { documentSource, fileFormat, formatted, parseMarkdown, plainText, serializeMarkdown, toMarkdown, type MarkdownSource, type MdNode } from './markdownDoc';
import { copyMarkdown, fieldSelection, fileName, filePathOf, isFileDocument, markdownIcon, markdownOptions, MarkdownText, MarkdownToggle, selectionMarkdown, useMarkdownMode } from './MarkdownView';
import { bridge, onThis, revealLabel } from './platform';
import { showUploads, startUploads } from './documentUploads';
import { openQuick } from './actions';
import { uploadImage } from './data';
import { aiTextDraft, getIntegrationsSource, textTaskDraft } from './integrationsData';
import { setLocalBack } from './Tabs';
import { FormatBubble, MentionMenu, SlashMenu, taskMentions } from './RichParts';
import { documentError, useDocuments, type DocumentRecord, type DocumentsSource } from './documentsData';
import { DocumentIcon, I } from './icons';
import { getUI, toast, usePaneLive, type Picker } from './store';
import { inSubmenu, subArrow, useSubmenu } from './layers/Submenu';
import { inTextField } from './textField';
import { openDocFile } from './attachFiles';
import { openTab } from './Tabs';
import { locale, t as tr } from '../../shared/i18n';
import { useT } from '../../shared/i18n/react';
import { tNode } from '../../shared/i18n/nodes';
import { blockLabel } from '../../shared/documentBlocks';
import './Documents.css';

export { useDocuments } from './documentsData';

export interface DocumentsProps { selectedDocumentId?: string | null; onOpenDocument?: (id: string) => void; onCloseDocument?: () => void; onDocumentDeleted?: (id: string) => void }


const duplicateIcon = <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true"><rect x="4.5" y="4.5" width="7.5" height="7.5" rx="1.5" /><path d="M9.5 2.5V2A.5.5 0 0 0 9 1.5H3A1.5 1.5 0 0 0 1.5 3v6a.5.5 0 0 0 .5.5h.5" /></svg>;
const copyIcon = <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" aria-hidden="true"><path d="M2.5 3.5h9M2.5 7h9M2.5 10.5h5.5" /></svg>;
export const folderIcon = <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" aria-hidden="true"><path d="M1.75 4.25a1 1 0 0 1 1-1h3.2l1.5 1.5h5.8a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1H2.75a1 1 0 0 1-1-1Z" /></svg>;
const folderPlusIcon = <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true"><path d="M1.75 4.25a1 1 0 0 1 1-1h3.2l1.5 1.5h5.8a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1H2.75a1 1 0 0 1-1-1Z" /><path d="M8 7.25v3.5M6.25 9h3.5" /></svg>;
const moveIcon = <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M1.5 7h8.5M7.5 4l3 3-3 3M12.5 2v10" /></svg>;
const gridIcon = <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" aria-hidden="true"><rect x="1.75" y="1.75" width="4.25" height="4.25" rx="1" /><rect x="8" y="1.75" width="4.25" height="4.25" rx="1" /><rect x="1.75" y="8" width="4.25" height="4.25" rx="1" /><rect x="8" y="8" width="4.25" height="4.25" rx="1" /></svg>;
const trashIcon = <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M2 3.5h10M5.5 3.5V2.2h3v1.3M3.3 3.5l.6 8.3h6.2l.6-8.3" /></svg>;

export function Documents(props: DocumentsProps): ReactElement {
  const { source, error } = useDocuments();
  const t = useT();
  if (isFileDocument(props.selectedDocumentId)) return <section className="view documents-view"><FileDocument path={filePathOf(props.selectedDocumentId)} onClose={() => openTab({ kind: 'documents' })} /></section>;
  if (!source) return <section className="view documents-view"><div className="vh"><span className="vt">{t('docs.title')}</span></div>{error && <div className="docs-alert" role="alert"><span>{error}</span></div>}</section>;
  return <DocumentsView key={`${source.scope}:${source.connectionId ?? ''}`} source={source} onCloseDocument={() => openTab({ kind: 'documents' })} {...props} />;
}

interface EditorHandle { flush: () => Promise<boolean>; revision: () => number; draft: () => DocumentDraft }

/** Opening another document, the list or a new one never waits on the network: unsaved edits are already kept on this Mac, and the closing editor saves them on its way out. */
interface MenuAction { label: string; icon: ReactElement; danger?: boolean; indent?: number; on?: boolean; run: () => void; /** A value item: its picker opens beside the menu on hover. */ submenu?: () => Picker }
interface MenuState { x: number; y: number; sections: MenuAction[][]; trigger: HTMLElement | null }
type OpenMenu = (event: React.MouseEvent<HTMLElement>, sections: MenuAction[][]) => void;
type Dragged = { kind: 'document' | 'folder'; id: string };
type Edge = 'before' | 'after';

let lastFolder: string | null = null;
let dragged: Dragged | null = null;
let intent: ReturnType<typeof setTimeout> | undefined;
/** The document last opened, marked in the list when you come back to it; and each folder's scroll position. */
let lastOpened: string | null = null;
const listScroll = new Map<string, { top: number; key?: string; offset?: number }>();
const ORDER_KEY = 'kepler.documents-order', VIEW_KEY = 'kepler.documents-view';
/** The home shows paper cards, or the list; searching always shows the list. */
type HomeView = 'cards' | 'list';
const readView = (): HomeView => {
  try { return localStorage.getItem(VIEW_KEY) === 'list' ? 'list' : 'cards'; } catch { return 'cards'; }
};
/** The cards' side padding, and how far the scroll moves before the cards on screen are worked out again. */
const GRID_PAD = 32, GRID_STEP = 200;
const ARROWS: Record<string, 'left' | 'right' | 'up' | 'down'> = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down', h: 'left', l: 'right', k: 'up', j: 'down' };
const readOrder = (): DocumentOrder => {
  try {
    const saved = localStorage.getItem(ORDER_KEY);
    return DOCUMENT_ORDERS.some((o) => o.order === saved) ? saved as DocumentOrder : 'edited';
  } catch { return 'edited'; }
};
/** `text` with every place one of `words` shows up marked. */
function marked(text: string, words: string[]): ReactNode {
  if (!words.length) return text;
  const pattern = new RegExp(`(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
  return text.split(pattern).map((part, i) => (i % 2 ? <mark key={i}>{part}</mark> : part));
}
/** What was typed while a document was still opening, put where the caret lands once it's there. */
let early: { id: string; text: string; pastes?: { text: string; html: string; files: File[] }[] } | null = null;

/** Where the caret and scroll were in each document, so reopening one puts you back where you left off. */
interface Place { from: number; to: number; scroll: number }
const PLACES_KEY = 'kepler.document-places', KEEP_PLACES = 60;
function readPlaces(): Record<string, Place> { try { return JSON.parse(localStorage.getItem(PLACES_KEY) || '{}') as Record<string, Place>; } catch { return {}; } }
function placeOf(scope: string, id: string): Place | null { return readPlaces()[`${scope}:${id}`] ?? null; }
function keepPlace(scope: string, id: string, place: Place): void {
  const places = readPlaces(), key = `${scope}:${id}`;
  delete places[key];
  places[key] = place;
  const keys = Object.keys(places);
  for (const old of keys.slice(0, Math.max(0, keys.length - KEEP_PLACES))) delete places[old];
  try { localStorage.setItem(PLACES_KEY, JSON.stringify(places)); } catch {}
}

export function DocumentsView({ source, selectedDocumentId, onOpenDocument, onCloseDocument, onDocumentDeleted }: DocumentsProps & { source: DocumentsSource }): ReactElement {
  const snapshot = useSyncExternalStore(source.subscribe, source.snapshot), paneLive = usePaneLive();
  const t = useT();
  const [selected, setSelected] = useState<string | null>(selectedDocumentId ?? null);
  const [loaded, setLoaded] = useState<{ document: DocumentRecord | null; missing: boolean; error: string | null }>({ document: null, missing: false, error: null });
  const [query, setQuery] = useState(''), [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false), [deleting, setDeleting] = useState(false);
  const [requestedAction, setRequestedAction] = useState<{ id: string; kind: 'rename' | 'duplicate' | 'delete' } | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [folderState, setFolderState] = useState<string | null>(lastFolder);
  const [order, setOrderState] = useState<DocumentOrder>(readOrder);
  const [view, setViewState] = useState<HomeView>(readView);
  const [box, setBox] = useState({ width: 0, height: 0, top: 0 });
  const focusing = useRef<string | null>(null);
  const [found, setFound] = useState<{ query: string; hits: DocumentMatch[] } | null>(null);
  const [cursor, setCursor] = useState<string | null>(lastOpened ? `d:${lastOpened}` : null);
  const index = useRef<HTMLDivElement>(null), search = useRef<HTMLInputElement>(null);
  const [renamingFolder, setRenamingFolder] = useState<string | null>(null), [dropTarget, setDropTarget] = useState<string | null>(null);
  const [between, setBetween] = useState<{ id: string; edge: Edge } | null>(null);
  const folder = folderState && snapshot.folders.some((f) => f._id === folderState) ? folderState : null;
  const goFolder = (next: string | null) => { lastFolder = next; setFolderState(next); setQuery(''); };
  const parentOf = (f: string) => snapshot.folders.find((x) => x._id === f)?.parentId ?? null;
  const editor = useRef<EditorHandle>(null), operation = useRef(false), [creating, setCreating] = useState(false);
  const now = useNow();
  const id = selectedDocumentId !== undefined ? selectedDocumentId : selected;
  useEffect(() => {
    setLoaded({ document: null, missing: false, error: null });
    setDeleting(false);
    setMenu(null);
    if (!id) return;
    return source.watch(id, (document, watchError) => {
      setLoaded((previous) => ({ document: document ?? previous.document, missing: !document && !watchError, error: watchError ?? null }));
    });
  }, [source, id]);
  const run = async (fn: () => Promise<void>) => {
    if (operation.current) return;
    operation.current = true;
    setBusy(true);
    setError(null);
    try { await fn(); } catch (cause) { setError(documentError(cause)); }
    finally { operation.current = false; setBusy(false); }
  };
  const navigate = (next: string) => {
    const row = index.current?.querySelector('[data-row="d:' + next + '"]');
    if (index.current && row && !query) listScroll.set(folder ?? '', { top: index.current.scrollTop, key: 'd:' + next, offset: row.getBoundingClientRect().top - index.current.getBoundingClientRect().top });
    lastOpened = next;
    setCursor(`d:${next}`);
    setSelected(next);
    onOpenDocument?.(next);
  };
  const open = (next: string) => {
    if (next === id || operation.current) return;
    setError(null);
    navigate(next);
  };
  const close = () => {
    if (operation.current) return;
    setError(null);
    setSelected(null);
    onCloseDocument?.();
  };
  const create = () => void run(async () => {
    setCreating(true);
    try {
      const next = await source.create(undefined, folder);
      if (early?.id === '') early = { ...early, id: next };
      setRequestedAction({ id: next, kind: 'rename' });
      navigate(next);
    } finally { setCreating(false); }
  });
  const saveCopy = () => void run(async () => {
    const draft = editor.current?.draft();
    if (!draft) return;
    const next = await source.create({ ...draft, title: t('docs.copyTitle', { title: documentTitle(draft.title).slice(0, 190) }) }, loaded.document?.folderId ?? null);
    navigate(next);
  });
  const remove = () => void run(async () => {
    if (!id || !loaded.document) return;
    if (editor.current && !await editor.current.flush()) throw new Error(t('docs.error.unsavedDelete'));
    await source.remove(id, editor.current?.revision() ?? loaded.document.revision);
    clearDraft(source.scope, id);
    setDeleting(false);
    setSelected(null);
    setLoaded({ document: null, missing: true, error: null });
    onDocumentDeleted?.(id);
  });
  const needle = query.trim().toLowerCase(), words = needle.split(/\s+/).filter(Boolean);
  const sorted = useMemo(() => orderedDocuments(snapshot.documents, order), [snapshot.documents, order]);
  const cards = view === 'cards' && !needle;
  /** Cards at the top level show every document, each with its folder, like the list's search does; inside a folder, its own. */
  const everywhere = cards && !folder;
  const documents = sorted.filter((item) => (needle ? words.every((word) => item.title.toLowerCase().includes(word)) : everywhere || (item.folderId ?? null) === folder));
  const subfolders = snapshot.folders.filter((item) => (needle ? words.every((word) => item.name.toLowerCase().includes(word)) : (item.parentId ?? null) === folder));
  const inText = found && found.query === needle ? found.hits.filter((hit) => !documents.some((d) => d._id === hit._id)) : [];
  const counts = useMemo(() => {
    const n = new Map<string, number>();
    for (const item of [...snapshot.folders.map((f) => f.parentId), ...snapshot.documents.map((d) => d.folderId)]) if (item) n.set(item, (n.get(item) ?? 0) + 1);
    return n;
  }, [snapshot.folders, snapshot.documents]);
  const cardKey = cards ? `${subfolders.map((f) => f._id).join()}|${documents.map((d) => d._id).join()}` : '';
  const layout = useMemo(() => gridLayout(box.width - 2 * GRID_PAD, cards ? subfolders.map((f) => f._id) : [], cards ? cardGroups(documents, order, now).map((g) => ({ label: g.label, ids: g.documents.map((d) => d._id) })) : []), [box.width, cardKey, order, Math.floor(now / 60_000), t]);
  const lines = cards && box.width ? visibleLines(layout, box.top, box.height) : [];
  const byId = useMemo(() => new Map(cards ? snapshot.documents.map((d) => [d._id, d]) : []), [snapshot.documents, cards]);
  const folderById = useMemo(() => new Map(snapshot.folders.map((f) => [f._id, f])), [snapshot.folders]);
  const headOf = useHeads(source, lines.flatMap((line) => (line.kind === 'cards' ? line.items.map((key) => byId.get(key.slice(2))!).filter(Boolean) : [])));
  const setView = (next: HomeView) => {
    setViewState(next);
    try { localStorage.setItem(VIEW_KEY, next); } catch {}
  };
  const setOrder = (next: DocumentOrder) => {
    setOrderState(next);
    try { localStorage.setItem(ORDER_KEY, next); } catch {}
  };
  useEffect(() => {
    if (needle.length < 2 || !source.search) return setFound(null);
    let live = true;
    const timer = setTimeout(() => { void source.search!(needle).then((hits) => { if (live) setFound({ query: needle, hits }); }, () => { if (live) setFound(null); }); }, 200);
    return () => { live = false; clearTimeout(timer); };
  }, [needle, source]);
  const rowKeys = [...subfolders.map((f) => `f:${f._id}`), ...documents.map((d) => `d:${d._id}`), ...inText.map((d) => `d:${d._id}`)];
  const rowButton = (key: string | null) => (key ? index.current?.querySelector<HTMLElement>(`[data-row="${key}"] [data-open]`) ?? null : null);
  /** Scrolls the cards so `key`'s line is in view (they're only drawn near the view), and focuses it once it's drawn. */
  const revealCard = (key: string) => {
    const line = lineOf(layout, key), scroller = index.current;
    if (!line || !scroller) return;
    if (line.top < scroller.scrollTop) scroller.scrollTop = line.top - 12;
    else if (line.top + line.height > scroller.scrollTop + scroller.clientHeight) scroller.scrollTop = line.top + line.height - scroller.clientHeight + 12;
    setBox((was) => ({ ...was, top: Math.floor(scroller.scrollTop / GRID_STEP) * GRID_STEP }));
  };
  useLayoutEffect(() => {
    const button = rowButton(focusing.current);
    if (!button) return;
    focusing.current = null;
    button.focus({ preventScroll: true });
  });
  const focusRow = (key: string | null) => {
    setCursor(key);
    if (cards && key) {
      revealCard(key);
      focusing.current = key;
      rowButton(key)?.focus({ preventScroll: true });
      return;
    }
    const button = rowButton(key);
    if (!button) return;
    button.focus({ preventScroll: true });
    button.closest('.docs-row')?.scrollIntoView({ block: 'nearest' });
  };
  useLayoutEffect(() => {
    const element = index.current;
    if (!element || !cards) return;
    const measure = () => setBox((was) => (was.width === element.clientWidth && was.height === element.clientHeight ? was : { ...was, width: element.clientWidth, height: element.clientHeight }));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [id, creating, snapshot.ready, cards]);
  useLayoutEffect(() => {
    if (id || !snapshot.ready || !index.current || (cards && !box.width)) return;
    const was = listScroll.get(folder ?? ''), scroller = index.current;
    if (cards) {
      const line = was?.key ? lineOf(layout, was.key) : undefined;
      scroller.scrollTop = line && was?.offset !== undefined ? line.top - was.offset : was?.top ?? 0;
      setBox((size) => ({ ...size, top: Math.floor(scroller.scrollTop / GRID_STEP) * GRID_STEP }));
      if (!was && cursor) revealCard(cursor);
      return;
    }
    scroller.scrollTop = was?.top ?? 0;
    const anchor = was?.key ? scroller.querySelector('[data-row="' + was.key + '"]') : null;
    if (anchor && was?.offset !== undefined) scroller.scrollTop += anchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top - was.offset;
    else rowButton(cursor)?.closest('.docs-row')?.scrollIntoView({ block: 'nearest' });
  }, [id, folder, snapshot.ready, cards, cards && box.width > 0]);
  useEffect(() => {
    if (id || !paneLive) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || menu || deleting || renamingFolder || getUI().layers.length) return;
      const mod = event.metaKey || event.ctrlKey, inSearch = event.target === search.current;
      if (!inSearch && inTextField(event.target)) return;
      const take = () => { event.preventDefault(); event.stopPropagation(); };
      if (mod && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'n') { take(); create(); return; }
      if (mod && !event.shiftKey && event.key.toLowerCase() === 'f') { take(); search.current?.focus(); search.current?.select(); return; }
      if (mod || event.altKey) return;
      const at = cursor ? rowKeys.indexOf(cursor) : -1;
      if (inSearch) {
        if (event.key === 'ArrowDown' && rowKeys.length) { take(); focusRow(rowKeys[0]); }
        else if (event.key === 'Enter' && rowKeys.length) { take(); rowButton(rowKeys[0])?.click(); }
        return;
      }
      if (event.key === '/') { take(); search.current?.focus(); }
      else if (cards && ARROWS[event.key]) {
        take();
        const direction = ARROWS[event.key], next = gridMove(layout, at >= 0 ? cursor : null, direction);
        if (next) focusRow(next);
        else if (direction === 'up') search.current?.focus();
      }
      else if (event.key === 'ArrowDown' || event.key === 'j') { take(); focusRow(rowKeys[Math.min(rowKeys.length - 1, at + 1)] ?? null); }
      else if (event.key === 'ArrowUp' || event.key === 'k') { take(); if (at <= 0) search.current?.focus(); else focusRow(rowKeys[at - 1]); }
      else if (event.key === 'Enter' && cursor && (!(event.target instanceof HTMLButtonElement) || event.target.hasAttribute('data-open'))) { take(); rowButton(cursor)?.click(); }
    };
    globalThis.addEventListener('keydown', onKey, true);
    return () => globalThis.removeEventListener('keydown', onKey, true);
  });
  const path = folderPath(snapshot.folders, folder);
  const newFolder = () => void run(async () => {
    const created = await source.createFolder(t('docs.untitledFolder'), folder);
    setRenamingFolder(created);
  });
  const moveTo = (item: Dragged, target: string | null) => void run(async () => {
    if (item.kind === 'document') await source.move(item.id, target);
    else if (item.id !== target) await source.moveFolder(item.id, target);
  });
  const moveMenu = (item: Dragged, from: string | null): MenuAction[][] => [
    [{ label: t('docs.title'), icon: DocumentIcon(), on: from === null, run: () => moveTo(item, null) }],
    folderTree(snapshot.folders, item.kind === 'folder' ? item.id : undefined).map(({ folder: f, depth }) => ({ label: f.name, icon: folderIcon, indent: depth + 1, on: from === f._id, run: () => moveTo(item, f._id) })),
  ].filter((section) => section.length);
  /** Move as a hover card: every folder, indented, and the place it is now ticked; typing finds one by name. */
  const movePicker = (item: Dragged, from: string | null) => (): Picker => ({
    placeholder: t('docs.moveToEllipsis'),
    items: (q) => moveMenu(item, from).flat().filter((a) => a.label.toLowerCase().includes(q.toLowerCase())).map((a) => ({ label: a.label, indent: q ? 0 : (a.indent ?? 1) - 1, icon: a.icon, current: a.on, run: a.run })),
  });
  const folderMenu = (id: string, parent: string | null): MenuAction[][] => [
    [{ label: t('docs.open'), icon: I.enter, run: () => goFolder(id) }, { label: t('settings.rename'), icon: I.pencil, run: () => setRenamingFolder(id) }, { label: t('docs.moveTo'), icon: moveIcon, run: () => undefined, submenu: movePicker({ kind: 'folder', id }, parent) }],
    [{ label: t('docs.deleteFolder'), icon: trashIcon, danger: true, run: () => void run(async () => {
      await source.removeFolder(id);
      toast(t('docs.folderDeleted'), false, 'success');
    }) }],
  ];
  const dropProps = (target: string | null) => ({
    onDragOver: (event: React.DragEvent) => {
      if (!dragged || (dragged.kind === 'folder' && dragged.id === target)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      if (dropTarget !== (target ?? 'root')) setDropTarget(target ?? 'root');
    },
    onDragLeave: () => setDropTarget(null),
    onDrop: (event: React.DragEvent) => {
      event.preventDefault();
      setDropTarget(null);
      if (dragged) moveTo(dragged, target);
      dragged = null;
    },
  });
  const dragProps = (item: Dragged) => ({
    draggable: true,
    onDragStart: (event: React.DragEvent) => { dragged = item; event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', item.id); },
    onDragEnd: () => { dragged = null; setDropTarget(null); setBetween(null); },
  });
  const place = (item: Dragged, beside: string, edge: Edge) => void run(async () => {
    const ids = (item.kind === 'document' ? documents : subfolders).map((x) => x._id).filter((x) => x !== item.id);
    const at = ids.indexOf(beside);
    if (at >= 0) await source.arrange(item.kind, item.id, folder, reordered(ids, item.id, edge === 'before' ? at : at + 1));
  });
  /** A row of \`kind\` takes drops of its own kind above or below it (beside it, for cards and tiles); a folder's middle still takes anything into it. */
  const rowDropProps = (kind: Dragged['kind'], id: string, across = false) => {
    const edgeAt = (event: React.DragEvent): Edge | null => {
      if (query || (kind === 'document' && (order !== 'manual' || everywhere)) || !dragged || dragged.kind !== kind || dragged.id === id) return null;
      const r = event.currentTarget.getBoundingClientRect(), f = across ? (event.clientX - r.left) / r.width : (event.clientY - r.top) / r.height;
      if (kind === 'document') return f < 0.5 ? 'before' : 'after';
      return f < 0.25 ? 'before' : f > 0.75 ? 'after' : null;
    };
    const into = kind === 'folder' ? dropProps(id) : null;
    return {
      onDragOver: (event: React.DragEvent) => {
        const edge = edgeAt(event);
        if (!edge) {
          if (between) setBetween(null);
          return into?.onDragOver(event);
        }
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        if (dropTarget) setDropTarget(null);
        if (between?.id !== id || between.edge !== edge) setBetween({ id, edge });
      },
      onDragLeave: () => { setBetween(null); into?.onDragLeave(); },
      onDrop: (event: React.DragEvent) => {
        const edge = edgeAt(event);
        setBetween(null);
        if (!edge) return into?.onDrop(event);
        event.preventDefault();
        if (dragged) place(dragged, id, edge);
        dragged = null;
      },
    };
  };
  const documentRow = (document: DocumentSummary, snippet?: string) => <div key={document._id} role="listitem" data-row={`d:${document._id}`} className={`docs-row${cursor === `d:${document._id}` ? ' on' : ''}${betweenClass(document._id)}`} {...dragProps({ kind: 'document', id: document._id })} {...rowDropProps('document', document._id)} onContextMenu={(event) => showMenu(event, documentMenu(document._id))} {...prefetchProps(document._id)}>
              <button className="docs-row-open" data-open="" disabled={busy} onClick={() => open(document._id)} onFocus={() => { setCursor(`d:${document._id}`); source.prefetch?.(document._id); }}><DocumentIcon /><span className="docs-row-name"><span className="docs-row-title">{marked(document.title, words)}</span>{snippet ?? document.preview ? <span className="docs-row-preview">{snippet ? marked(snippet, words) : document.preview}</span> : null}</span>{query && document.folderId ? <span className="docs-row-where">{folderPath(snapshot.folders, document.folderId).map((p) => p.name).join(' / ')}</span> : null}</button>
              <span className="docs-row-date">{formatDate(document.createdAt, now)}</span>
              <span className="docs-row-date" title={new Date(document.updatedAt).toLocaleString()}>{since(document.updatedAt, now)}</span>
              <button className="docs-row-more" aria-label={t('docs.actionsFor', { name: document.title })} aria-haspopup="menu" disabled={busy} onClick={(event) => showMenu(event, documentMenu(document._id))}>{I.dots}</button>
            </div>;
  const folderName = (f: FolderSummary) => <input className="docs-folder-name" autoFocus aria-label={t('docs.folderName')} defaultValue={f.name} onFocus={(event) => event.currentTarget.select()} onBlur={(event) => {
    const name = event.currentTarget.value.trim();
    setRenamingFolder(null);
    if (name && name !== f.name) void run(async () => { await source.renameFolder(f._id, name); });
  }} onKeyDown={(event) => {
    event.stopPropagation();
    if (event.key === 'Enter') event.currentTarget.blur();
    if (event.key === 'Escape') { event.currentTarget.value = f.name; event.currentTarget.blur(); }
  }} />;
  const folderCount = (f: FolderSummary) => { const n = counts.get(f._id) ?? 0; return n ? t('docs.items', { count: n }) : t('docs.empty'); };
  const prefetchProps = (documentId: string) => ({ onPointerEnter: () => { clearTimeout(intent); intent = setTimeout(() => source.prefetch?.(documentId), 60); }, onPointerLeave: () => clearTimeout(intent) });
  const card = (document: DocumentSummary) => {
    const where = document.folderId ? folderById.get(document.folderId) : undefined;
    return <div key={document._id} role="listitem" data-row={`d:${document._id}`} className={`docs-card${cursor === `d:${document._id}` ? ' on' : ''}${betweenClass(document._id)}`} {...dragProps({ kind: 'document', id: document._id })} {...rowDropProps('document', document._id, true)} onContextMenu={(event) => showMenu(event, documentMenu(document._id))} {...prefetchProps(document._id)}>
      <Paper title={document.title} head={headOf(document._id)} preview={document.preview} />
      <button className="docs-card-open" data-open="" disabled={busy} onClick={() => open(document._id)} onFocus={() => { setCursor(`d:${document._id}`); source.prefetch?.(document._id); }}><span className="docs-card-title">{document.title}</span><span className="docs-card-meta" style={{ '--c': where ? folderColour(where._id) : 'var(--text-3)' } as React.CSSProperties}><i />{where?.name ?? t('docs.title')} · {since(document.updatedAt, now)}</span></button>
      <button className="docs-card-more" aria-label={t('docs.actionsFor', { name: document.title })} aria-haspopup="menu" disabled={busy} onClick={(event) => showMenu(event, documentMenu(document._id))}>{I.dots}</button>
    </div>;
  };
  const tile = (f: FolderSummary) => <div key={f._id} role="listitem" data-row={`f:${f._id}`} className={`docs-tile${dropTarget === f._id ? ' drop' : ''}${cursor === `f:${f._id}` ? ' on' : ''}${betweenClass(f._id)}`} style={{ '--c': folderColour(f._id) } as React.CSSProperties} {...(renamingFolder === f._id ? {} : dragProps({ kind: 'folder', id: f._id }))} {...rowDropProps('folder', f._id, true)} onContextMenu={(event) => showMenu(event, folderMenu(f._id, f.parentId ?? null))}>
    {renamingFolder === f._id ? <label className="docs-tile-open"><i>{folderIcon}</i>{folderName(f)}</label> : <button className="docs-tile-open" data-open="" disabled={busy} onClick={() => goFolder(f._id)} onFocus={() => setCursor(`f:${f._id}`)}><i>{folderIcon}</i><b>{f.name}</b><span>{counts.get(f._id) ?? 0}</span></button>}
    <button className="docs-tile-more" aria-label={t('docs.actionsFor', { name: f.name })} aria-haspopup="menu" disabled={busy} onClick={(event) => showMenu(event, folderMenu(f._id, f.parentId ?? null))}>{I.dots}</button>
  </div>;
  const betweenClass = (id: string) => (between?.id === id ? ` drop-${between.edge}` : '');
  const current = loaded.document?._id === id ? loaded.document : null;
  const summary = id ? snapshot.documents.find((d) => d._id === id) : undefined;
  useEffect(() => {
    if (!requestedAction || current?._id !== requestedAction.id) return;
    setRequestedAction(null);
    if (requestedAction.kind === 'delete') setDeleting(true);
    else if (requestedAction.kind === 'duplicate') saveCopy();
    else if (!globalThis.document.activeElement?.closest('.docs-title, .docs-prose')) {
      const title = liveQuery<HTMLTextAreaElement>('.docs-title');
      title?.focus();
      title?.select();
    }
  }, [requestedAction, current]);
  const menuAt = useRef({ x: 0, y: 0 });
  const showMenu: OpenMenu = (event, sections) => {
    event.preventDefault();
    event.stopPropagation();
    const trigger = event.type === 'contextmenu' ? null : event.currentTarget;
    const rect = trigger?.getBoundingClientRect();
    menuAt.current = { x: rect ? rect.right - 200 : event.clientX, y: rect ? rect.bottom + 4 : event.clientY };
    setMenu((previous) => trigger && previous?.trigger === trigger ? null : { ...menuAt.current, sections, trigger });
  };
  const documentMenu = (documentId: string): MenuAction[][] => {
    const request = (kind: 'rename' | 'duplicate' | 'delete') => () => {
      setRequestedAction({ id: documentId, kind });
      open(documentId);
    };
    return [
      [{ label: t('docs.open'), icon: I.enter, run: () => open(documentId) }, { label: t('settings.rename'), icon: I.pencil, run: request('rename') }, { label: t('docs.duplicate'), icon: duplicateIcon, run: request('duplicate') }, { label: t('docs.moveTo'), icon: moveIcon, run: () => undefined, submenu: movePicker({ kind: 'document', id: documentId }, snapshot.documents.find((d) => d._id === documentId)?.folderId ?? null) }],
      [{ label: t('settings.delete'), icon: trashIcon, danger: true, run: request('delete') }],
    ];
  };
  const alert = (error || snapshot.error || loaded.error) && <div className="docs-alert" role="alert"><span>{error || snapshot.error || loaded.error}</span><button aria-label={t('docs.dismissError')} onClick={() => setError(null)}>{I.x}</button></div>;
  const leaveTo = (target: string | null) => { goFolder(target); close(); };
  useEffect(() => {
    const parent = loaded.document?.parentId;
    setLocalBack(id ? () => (parent && snapshot.documents.some((d) => d._id === parent) ? open(parent) : leaveTo(loaded.document?.folderId ?? null)) : folder ? () => goFolder(parentOf(folder)) : null);
    return () => setLocalBack(null);
  });
  const crumbs = (title?: ReactNode) => <span className="vt crumbs docs-crumbs"><button className="crumb" disabled={busy} onClick={() => leaveTo(null)}>{t('docs.title')}</button>{folderPath(snapshot.folders, loaded.document?.folderId).map((f) => <span key={f._id} className="docs-crumb-step"><span className="crumb-sep">{I.right}</span><button className="crumb" disabled={busy} onClick={() => leaveTo(f._id)}>{f.name}</button></span>)}{parentPages(snapshot.documents, loaded.document?.parentId).map((d) => <span key={d._id} className="docs-crumb-step"><span className="crumb-sep">{I.right}</span><button className="crumb" disabled={busy} onClick={() => open(d._id)}>{d.title}</button></span>)}{title !== undefined && <><span className="crumb-sep">{I.right}</span><span className="docs-crumb-title">{title}</span></>}</span>;
  return (
    <section className="view documents-view" onKeyDown={(event) => {
      if (event.key === 'Escape' && deleting) { event.preventDefault(); setDeleting(false); }
      if (event.target instanceof Element && event.target.closest('button,[role="dialog"]')) event.stopPropagation();
    }}>
      {!id && !creating ? <>
        <div className="vh">
          <span className="vt crumbs docs-crumbs">
            {folder ? <button className={`crumb ${dropTarget === 'root' ? 'drop' : ''}`} onClick={() => goFolder(null)} {...dropProps(null)}>{t('docs.title')}</button> : <span>{t('docs.title')}</span>}
            {path.map((f, i) => <span key={f._id} className="docs-crumb-step"><span className="crumb-sep">{I.right}</span>{i < path.length - 1 ? <button className={`crumb ${dropTarget === f._id ? 'drop' : ''}`} onClick={() => goFolder(f._id)} {...dropProps(f._id)}>{f.name}</button> : <span className="docs-crumb-title">{f.name}</span>}</span>)}
          </span>
          <span className="vh-div" />
          <label className={`btn ghost docs-search ${query ? 'on' : ''}`}>{I.search}<input ref={search} aria-label={t('docs.search')} placeholder={t('docs.searchShort')} value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={(event) => { if (event.key === 'Escape' && query) { event.stopPropagation(); setQuery(''); } }} /></label>
          <span className="sp" />
          <div className="seg docs-view-seg" role="group" aria-label={t('docs.showAs')}>
            <button className={view === 'cards' ? 'on' : ''} aria-pressed={view === 'cards'} title={t('docs.cards')} aria-label={t('docs.cards')} onClick={() => setView('cards')}>{gridIcon}</button>
            <button className={view === 'list' ? 'on' : ''} aria-pressed={view === 'list'} title={t('docs.list')} aria-label={t('docs.list')} onClick={() => setView('list')}>{I.list}</button>
          </div>
          <button className="btn ghost docs-order" aria-haspopup="menu" title={t('docs.sort')} onClick={(event) => showMenu(event, [DOCUMENT_ORDERS.map(({ order: o, label }) => ({ label: t(label), icon: I.sliders, on: o === order, run: () => setOrder(o) }))])}>{I.sliders}<span>{t(DOCUMENT_ORDERS.find((o) => o.order === order)!.label)}</span></button>
          <button className="btn ghost icon" title={t('docs.newFolder')} aria-label={t('docs.newFolder')} onClick={newFolder} disabled={busy || !snapshot.ready}>{folderPlusIcon}</button>
          <button className="btn" onClick={create} disabled={busy || !snapshot.ready}>{I.plus}{t('docs.newDocument')}</button>
        </div>
        {alert}
        <div className="docs-index" ref={index} onScroll={(event) => {
          const top = event.currentTarget.scrollTop;
          if (!query) listScroll.set(folder ?? '', { top });
          if (cards && Math.floor(top / GRID_STEP) * GRID_STEP !== box.top) setBox((was) => ({ ...was, top: Math.floor(top / GRID_STEP) * GRID_STEP }));
        }}>
          {!snapshot.ready && cards ? <div className="docs-grid-skel" aria-busy="true" aria-label={t('docs.loading')}>{[0, 1, 2, 3, 4, 5].map((n) => <span key={n} className="docs-paper" />)}</div> : !snapshot.ready ? <div className="docs-table" aria-busy="true" aria-label={t('docs.loading')}>{[0, 1, 2, 3, 4, 5].map((n) => <div key={n} className="docs-row docs-row-skel"><span className="docs-skel" /></div>)}</div> : !documents.length && !subfolders.length && !inText.length ? <div className="docs-empty">{query ? <p>{found?.query === needle || needle.length < 2 || !source.search ? t('docs.noMatch', { query: query.trim() }) : t('docs.searching')}</p> : <><p>{t(folder ? 'docs.folderEmpty' : 'docs.none')}</p><button className="btn" onClick={create} disabled={busy}>{I.plus}{t('docs.newDocument')}</button></>}</div> : cards ? <div className="docs-grid" role="list" aria-label={t('docs.title')} style={{ height: layout.height, '--paper-scale': layout.card / PAPER_WIDTH, '--paper-h': `${Math.round(layout.card * 1.25)}px` } as React.CSSProperties}>
            {lines.map((line) => line.kind === 'label'
              ? <div key={line.key} className="docs-grid-label" style={{ top: line.top }} aria-hidden="true">{line.label}</div>
              : <div key={line.key} role="none" className={`docs-grid-line ${line.kind}`} style={{ top: line.top, height: line.height, gridTemplateColumns: `repeat(${line.kind === 'folders' ? layout.folderColumns : layout.columns}, minmax(0, 1fr))` }}>
                {line.items.map((key) => {
                  const item = key.startsWith('f:') ? folderById.get(key.slice(2)) : byId.get(key.slice(2));
                  return !item ? null : 'name' in item ? tile(item) : card(item);
                })}
              </div>)}
          </div> : <div className="docs-table" role="list" aria-label={t('docs.title')}>
            <div className="docs-row docs-row-head" aria-hidden="true"><span>{t('docs.col.name')}</span><span>{t('docs.col.created')}</span><span>{t('docs.col.updated')}</span><span /></div>
            {subfolders.map((f) => <div key={f._id} role="listitem" data-row={`f:${f._id}`} className={`docs-row docs-folder ${dropTarget === f._id ? 'drop' : ''}${cursor === `f:${f._id}` ? ' on' : ''}${betweenClass(f._id)}`} {...(renamingFolder === f._id ? {} : dragProps({ kind: 'folder', id: f._id }))} {...rowDropProps('folder', f._id)} onContextMenu={(event) => showMenu(event, folderMenu(f._id, f.parentId ?? null))}>
              {renamingFolder === f._id ? <label className="docs-row-open">{folderIcon}{folderName(f)}</label> : <button className="docs-row-open" data-open="" disabled={busy} onClick={() => goFolder(f._id)} onFocus={() => setCursor(`f:${f._id}`)}>{folderIcon}<span>{marked(f.name, words)}</span>{query && f.parentId ? <span className="docs-row-where">{folderPath(snapshot.folders, f.parentId).map((p) => p.name).join(' / ')}</span> : null}</button>}
              <span className="docs-row-date">{formatDate(f.createdAt, now)}</span>
              <span className="docs-row-date">{folderCount(f)}</span>
              <button className="docs-row-more" aria-label={t('docs.actionsFor', { name: f.name })} aria-haspopup="menu" disabled={busy} onClick={(event) => showMenu(event, folderMenu(f._id, f.parentId ?? null))}>{I.dots}</button>
            </div>)}
            {documents.map((document) => documentRow(document))}
            {inText.length ? <div className="docs-row docs-row-head docs-row-sec" aria-hidden="true"><span>{t('docs.inText')}</span></div> : null}
            {inText.map((hit) => documentRow(hit, hit.snippet))}
          </div>}
        </div>
      </> : !current ? <>
        <div className="vh">{crumbs(loaded.missing ? undefined : summary?.title ?? '')}</div>
        {alert}
        {loaded.missing ? <div className="docs-empty"><p>{t('docs.gone')}</p><button className="btn" onClick={close}>{t('docs.back')}</button></div> : !loaded.error && <div className="docs-canvas"><article className="docs-page docs-loading" aria-busy="true" aria-label={t('docs.opening')}><textarea className="docs-title" readOnly autoFocus rows={1} tabIndex={-1} aria-label={t('docs.documentTitle')} value={summary?.title ?? ''} onKeyDown={(event) => {
          if (event.metaKey || event.ctrlKey || event.altKey || (event.key !== 'Enter' && event.key.length !== 1)) return;
          event.preventDefault();
          const was = early?.id === (id ?? '') ? early : { id: id ?? '', text: '' };
          early = { ...was, text: was.text + (event.key === 'Enter' ? '\n' : event.key) };
        }} onPaste={(event) => {
          const data = event.clipboardData;
          event.preventDefault();
          const was = early?.id === (id ?? '') ? early : { id: id ?? '', text: '' };
          early = { ...was, pastes: [...(was.pastes ?? []), { text: data.getData('text/plain'), html: data.getData('text/html'), files: [...data.files] }] };
        }} /><span className="docs-skel" /><span className="docs-skel" /><span className="docs-skel" /></article></div>}
      </> : <DocumentEditor key={`${source.scope}:${current._id}`} ref={editor} document={current} rename={requestedAction?.kind === 'rename' && requestedAction.id === current._id} source={source} now={now} crumbs={crumbs} onMenu={showMenu} onDelete={() => setDeleting(true)} onSaveCopy={saveCopy} busy={busy} onOpenPage={(next, created) => { if (created) setRequestedAction({ id: next, kind: 'rename' }); open(next); }}>
        {alert}
        {loaded.missing && <div className="docs-alert" role="alert"><span>{t('docs.deletedElsewhere')}</span><button onClick={saveCopy} disabled={busy}>{t('docs.saveCopy')}</button></div>}
      </DocumentEditor>}
      {menu && <DocumentMenu menu={menu} onClose={() => setMenu(null)} />}
      {deleting && current && <div className="docs-dialog-backdrop" onPointerDown={(event) => { if (event.target === event.currentTarget && !busy) setDeleting(false); }}><div className="docs-dialog" role="alertdialog" aria-modal="true" aria-labelledby="document-delete-title" aria-describedby="document-delete-body" onKeyDown={(event) => {
        if (event.key !== 'Tab') return;
        const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
        if (!buttons.length) { event.preventDefault(); return; }
        const first = buttons[0], last = buttons[buttons.length - 1];
        if (event.shiftKey && event.target === first) { event.preventDefault(); last.focus(); }
        if (!event.shiftKey && event.target === last) { event.preventDefault(); first.focus(); }
      }}><h2 id="document-delete-title">{t('docs.delete.title')}</h2><p id="document-delete-body">{t('docs.delete.body', { title: current.title })}</p><div><button className="btn ghost" autoFocus disabled={busy} onClick={() => setDeleting(false)}>{t('settings.cancel')}</button><button className="btn docs-danger" disabled={busy} onClick={remove}>{t('settings.delete')}</button></div></div></div>}
    </section>
  );
}

function DocumentMenu({ menu, onClose }: { menu: MenuState; onClose: () => void }): ReactElement {
  const box = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: menu.x, top: menu.y });
  const [active, setActive] = useState(-1);
  const actions = menu.sections.flat();
  const sub = useSubmenu({ box, picker: (i) => actions[i]?.submenu, setAt: setActive, done: onClose });
  useLayoutEffect(() => {
    const rect = box.current?.getBoundingClientRect();
    if (rect) setPosition({ left: Math.max(8, Math.min(menu.x, globalThis.innerWidth - rect.width - 8)), top: Math.max(8, Math.min(menu.y, globalThis.innerHeight - rect.height - 8)) });
    box.current?.focus();
    setActive(-1);
    const away = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!box.current?.contains(target) && !menu.trigger?.contains(target) && !inSubmenu(target)) onClose();
    };
    globalThis.document.addEventListener('pointerdown', away, true);
    globalThis.addEventListener('blur', onClose);
    globalThis.addEventListener('resize', onClose);
    return () => {
      globalThis.document.removeEventListener('pointerdown', away, true);
      globalThis.removeEventListener('blur', onClose);
      globalThis.removeEventListener('resize', onClose);
    };
  }, [menu]);
  const choose = (index: number) => {
    const action = actions[index];
    if (!action) return;
    if (action.submenu) return sub.open(index);
    onClose();
    action.run();
  };
  let index = -1;
  return createPortal(<><div ref={box} className="pop docs-menu" role="menu" tabIndex={-1} style={position} {...sub.menu} onContextMenu={(event) => { event.preventDefault(); event.stopPropagation(); }} onKeyDown={(event) => {
    event.stopPropagation();
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      sub.close();
      setActive((value) => (value + (event.key === 'ArrowDown' ? 1 : value < 0 ? actions.length : -1) + actions.length) % actions.length);
    } else if (event.key === 'ArrowRight' && sub.has(active)) {
      event.preventDefault();
      sub.open(active);
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      choose(active);
    } else if (event.key === 'Escape' || event.key === 'Tab') {
      event.preventDefault();
      onClose();
      menu.trigger?.focus();
    }
  }}>
    {menu.sections.map((section, sectionIndex) => <div key={sectionIndex} className="docs-menu-section">{section.map((action) => {
      const itemIndex = ++index;
      return <button key={itemIndex} type="button" role="menuitem" tabIndex={-1} className={`${itemIndex === active ? 'on' : ''} ${action.danger ? 'danger' : ''}`} style={action.indent ? { paddingLeft: 8 + action.indent * 14 } : undefined} aria-current={action.on || undefined} {...sub.item(itemIndex)} onMouseLeave={() => { if (sub.shown === null) setActive(-1); }} onClick={() => choose(itemIndex)}>{action.icon}<span className="docs-menu-label">{action.label}</span>{action.on ? <span className="docs-menu-check">{I.check}</span> : null}{action.submenu ? subArrow : null}</button>;
    })}</div>)}
  </div>{sub.card}</>, globalThis.document.body);
}

function useNow(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

function draftKey(scope: string, id: string): string { return `kepler.document-draft:${encodeURIComponent(scope)}:${id}`; }
function clearDraft(scope: string, id: string): void { try { localStorage.removeItem(draftKey(scope, id)); } catch {} }
const isDraft = (value: unknown): value is DocumentDraft => !!value && typeof (value as DocumentDraft).title === 'string' && typeof (value as DocumentDraft).content === 'string';
/** Unsaved edits kept on this Mac, with the revision and saved version they started from so they can merge with whatever was saved since. */
function initialDraft(scope: string, document: DocumentRecord): { draft: DocumentDraft; revision: number; base: DocumentDraft | null } | null {
  try {
    const value = JSON.parse(localStorage.getItem(draftKey(scope, document._id)) || 'null') as (DocumentDraft & { revision?: unknown; base?: unknown }) | null;
    if (isDraft(value) && typeof value.revision === 'number' && Number.isInteger(value.revision)) {
      parseDocument(value.content);
      const revision = value.revision, base = value.base;
      return { draft: { title: value.title, content: value.content }, revision, base: isDraft(base) ? base : revision === document.revision ? { title: document.title, content: document.content } : null };
    }
  } catch {}
  return null;
}

interface DocumentEditorProps { document: DocumentRecord; rename?: boolean; source: DocumentsSource; now: number; onOpenPage: (id: string, created?: boolean) => void; crumbs: (title: ReactNode) => ReactElement; onMenu: OpenMenu; onDelete: () => void; onSaveCopy: () => void; busy: boolean; children?: ReactNode }

const DocumentEditor = forwardRef<EditorHandle, DocumentEditorProps>(function DocumentEditor({ document, rename, source, now, onOpenPage, crumbs, onMenu, onDelete, onSaveCopy, busy, children }, ref) {
  const t = useT();
  const [slash, setSlash] = useState<SlashState | null>(null), [, redraw] = useState(0), [linkOpen, setLinkOpen] = useState(false);
  const [mention, setMention] = useState<MentionState | null>(null);
  const [recovery] = useState(() => initialDraft(source.scope, document));
  const [title, setTitle] = useState(recovery?.draft.title ?? document.title);
  const [contentError, setContentError] = useState<string | null>(null);
  const [confirmReload, setConfirmReload] = useState(false), [recoveryError, setRecoveryError] = useState(false);
  const mounted = useRef(true), saver = useRef<DocumentAutosave | null>(null), shown = useRef(''), keepTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [slow, setSlow] = useState(false);
  const place = useRef<Place | null>(null), canvas = useRef<HTMLDivElement>(null), titleField = useRef<HTMLTextAreaElement>(null);
  /** Writes unsaved edits to this Mac (or clears them once saved); typing batches the write, leaving does it at once. */
  const keepDraft = () => {
    clearTimeout(keepTimer.current);
    const save = saver.current;
    if (!save) return;
    try {
      if (save.dirty) localStorage.setItem(draftKey(source.scope, document._id), JSON.stringify({ ...save.current, revision: save.revision, base: save.savedVersion }));
      else clearDraft(source.scope, document._id);
    } catch { if (mounted.current) setRecoveryError(true); }
  };
  if (!saver.current) saver.current = new DocumentAutosave(recovery ? recovery.base : { title: document.title, content: document.content }, recovery?.revision ?? document.revision, (draft, revision) => {
    parseDocument(draft.content);
    return source.update(document._id, { ...draft, title: documentTitle(draft.title) }, revision);
  }, () => {
    const save = saver.current;
    if (!save) return;
    clearTimeout(keepTimer.current);
    if (save.dirty) keepTimer.current = setTimeout(keepDraft, 250);
    else keepDraft();
    const face = `${save.state}|${save.error ? 1 : 0}|${save.dirty ? 1 : 0}`;
    if (mounted.current && face !== shown.current) { shown.current = face; redraw((version) => version + 1); }
  }, 700, recovery?.draft);
  const save = saver.current;
  const openPage = useRef(onOpenPage);
  openPage.current = onOpenPage;
  const newPage = (instance: Editor, at?: number) => void source.create(undefined, document.folderId ?? null, document._id).then((id) => {
    const link = { type: 'pageLink', attrs: { docId: id, title: null } };
    if (at === undefined) instance.chain().focus().insertContent(link).run();
    else instance.chain().insertContentAt(at, link).run();
    openPage.current(id, true);
  }, (cause: unknown) => toast(t('docs.error.page', { error: documentError(cause) }), false, 'error'));
  const subPages = useMemo(() => ({ source, now, open: (id: string) => openPage.current(id) }), [source, now]);
  const folder = document.folderId ? source.snapshot().folders.find((f) => f._id === document.folderId) : undefined;
  const editor = useEditor({
    extensions: documentExtensions(setSlash, { pages: { list: () => (source.snapshot().ready ? source.snapshot().documents : null), subscribe: source.subscribe, open: (id) => openPage.current(id) }, pageView: ReactNodeViewRenderer(SubPageCard, { className: 'docs-subpage-view' }), onNewPage: newPage, blockHandles: true, upload: uploadImage, onUploadError: (cause) => toast(t('docs.upload.failed', { error: documentError(cause) }), false, 'error'), onOpenFile: openDocFile, onLinkKey: () => setLinkOpen(true), onTooLarge: (length) => toast(t('docs.pasteTooLarge', { count: length, max: 250000 }), false, 'error'), tasks: taskMentions, onMention: setMention, keepUploads: (files) => startUploads(source, document._id, files) }),
    content: (() => { try { return parseDocument(recovery?.draft.content ?? document.content); } catch { return { type: 'doc', content: [{ type: 'paragraph' }] }; } })(),
    editorProps: { attributes: { class: 'docs-prose', role: 'textbox', 'aria-label': tr('docs.content'), 'aria-multiline': 'true', spellcheck: 'true' } },
    onUpdate: ({ editor: instance, transaction }) => {
      if (!transaction.docChanged) return;
      save.change({ ...save.current, content: JSON.stringify(instance.getJSON()) });
    },
    onBlur: ({ editor: instance }) => { exitSuggestion(instance.view, slashKey); exitSuggestion(instance.view, mentionKey); void save.flush(); },
    onSelectionUpdate: ({ editor: instance }) => { place.current = { from: instance.state.selection.from, to: instance.state.selection.to, scroll: canvas.current?.scrollTop ?? 0 }; },
  }, []);
  useLayoutEffect(() => {
    if (!editor) return;
    const was = placeOf(source.scope, document._id), size = editor.state.doc.content.size;
    const typed = early?.id === document._id ? early : null;
    early = null;
    const text = typed?.text ?? '', cut = text.indexOf('\n');
    const paste = ({ text: plain, html = '', files = [] }: { text: string; html?: string; files?: File[] }) => {
      const data = new DataTransfer();
      if (plain) data.setData('text/plain', plain);
      if (html) data.setData('text/html', html);
      for (const file of files) data.items.add(file);
      editor.view.dom.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    };
    const name = (value: string) => { setTitle(value); save.change({ ...save.current, title: value }); };
    if (rename && cut < 0 && !typed?.pastes?.length) {
      titleField.current?.focus();
      if (text) name(text); else titleField.current?.select();
    } else {
      if (rename) {
        if (cut !== 0 && text) name(cut < 0 ? text : text.slice(0, cut));
        editor.commands.setTextSelection(1);
        editor.view.focus();
        if (cut >= 0 && cut < text.length - 1) paste({ text: text.slice(cut + 1) });
      } else {
        if (was) {
          editor.commands.setTextSelection({ from: Math.min(was.from, size), to: Math.min(was.to, size) });
          if (canvas.current) canvas.current.scrollTop = was.scroll;
          editor.view.focus();
        } else editor.commands.focus('start', { scrollIntoView: false });
        if (text) paste({ text });
      }
      for (const pasted of typed?.pastes ?? []) paste(pasted);
    }
    place.current = { from: editor.state.selection.from, to: editor.state.selection.to, scroll: canvas.current?.scrollTop ?? 0 };
    return () => { if (place.current) keepPlace(source.scope, document._id, place.current); };
  }, [editor]);
  useEffect(() => {
    mounted.current = true;
    if (recovery) save.change(recovery.draft);
    const beforeUnload = () => { keepDraft(); void save.flush(); };
    const visibility = () => { if (globalThis.document.visibilityState === 'hidden') { keepDraft(); void save.flush(); } };
    globalThis.addEventListener('beforeunload', beforeUnload);
    globalThis.document.addEventListener('visibilitychange', visibility);
    return () => {
      mounted.current = false;
      keepDraft();
      const finishing = save.flush().finally(() => { keepDraft(); save.dispose(); });
      source.keepAlive?.(finishing);
      void finishing;
      globalThis.removeEventListener('beforeunload', beforeUnload);
      globalThis.document.removeEventListener('visibilitychange', visibility);
    };
  }, [save, recovery]);
  useEffect(() => editor ? showUploads(editor, source, document._id) : undefined, [editor]);
  useEffect(() => {
    if (!editor) return;
    const show = (draft: DocumentDraft, kept: number, otherTitle?: string) => {
      if (editor.isDestroyed) return;
      setTitle(draft.title);
      showVersion(editor, parseDocument(draft.content));
      if (kept) toast(t('docs.merged'), false, 'info');
      if (otherTitle !== undefined) toast(t('docs.keptTitle', { title: otherTitle.trim() || t('docs.untitled') }), false, 'info', { label: t('docs.useIt'), run: () => {
        setTitle(otherTitle);
        save.change({ ...save.current, title: otherTitle });
      } });
    };
    save.onRemote = show;
    try { parseDocument(document.content); } catch (cause) { setContentError(documentError(cause)); editor.setEditable(false); return; }
    const next = save.receiveRemote({ title: document.title, content: document.content }, document.revision);
    if (next) show(next.draft, next.kept, next.otherTitle);
  }, [document.content, document.title, document.revision, editor, save]);
  useEffect(() => {
    if (save.state !== 'saving' && save.state !== 'pending') return setSlow(false);
    const timer = setTimeout(() => setSlow(true), 2500);
    return () => clearTimeout(timer);
  }, [save.state]);
  useImperativeHandle(ref, () => ({ flush: () => contentError ? Promise.resolve(false) : save.flush(), revision: () => save.revision, draft: () => ({ ...save.current }) }), [save, contentError]);
  const reload = () => {
    if (!editor) return;
    clearDraft(source.scope, document._id);
    if (!save.reset({ title: document.title, content: document.content }, document.revision)) return;
    setTitle(document.title);
    editor.commands.setContent(parseDocument(document.content), { emitUpdate: false });
    setConfirmReload(false);
  };
  const markdownOpts = useMemo(() => (editor ? markdownOptions(editor.schema, 'document', (node) => node.type === 'taskMention' ? mentionText(taskMentions, String(node.attrs?.taskId)) : source.snapshot().documents.find((d) => d._id === node.attrs?.docId)?.title ?? String(node.attrs?.title || t('docs.untitled'))) : null), [editor, source]);
  const [markdown, setMarkdown] = useState(''), [markdownError, setMarkdownError] = useState<string | null>(null);
  const markdownText = useRef(''), markdownSource = useRef<MarkdownSource | null>(null), markdownTimer = useRef<ReturnType<typeof setTimeout>>(undefined), applying = useRef(false), markdownField = useRef<HTMLTextAreaElement>(null);
  /** The document as Markdown, written fresh from its blocks. */
  const showMarkdown = () => {
    if (!editor || !markdownOpts) return;
    const json = editor.getJSON() as MdNode;
    markdownSource.current = documentSource(json, markdownOpts);
    markdownText.current = serializeMarkdown(json, markdownOpts, markdownSource.current);
    setMarkdown(markdownText.current);
  };
  /** Markdown typed in the Markdown view, into the document: blocks whose Markdown didn't change keep what they were, chips and sub-pages included. */
  const applyMarkdown = () => {
    clearTimeout(markdownTimer.current);
    markdownTimer.current = undefined;
    if (!editor || !markdownOpts || !markdownSource.current) return;
    const { doc, source: next } = parseMarkdown(markdownText.current, markdownOpts, markdownSource.current);
    try { parseDocument(JSON.stringify(doc)); } catch (cause) { setMarkdownError(documentError(cause)); return; }
    setMarkdownError(null);
    markdownSource.current = next;
    const tr = versionTr(editor.state, doc as Record<string, unknown>);
    if (!tr) return;
    applying.current = true;
    try { editor.view.dispatch(tr.setMeta('preventUpdate', false)); } finally { applying.current = false; }
  };
  const wholeMarkdown = () => (editor && markdownOpts ? `# ${title.trim() || t('docs.untitled')}\n\n${toMarkdown((editor.getJSON().content ?? []) as MdNode[], markdownOpts)}\n` : '');
  const [raw, toggleRaw] = useMarkdownMode((next) => { if (next) showMarkdown(); else applyMarkdown(); }, () => {
    const picked = raw ? fieldSelection(markdownField.current) : editor && markdownOpts ? selectionMarkdown(editor, markdownOpts) : '';
    copyMarkdown(picked || wholeMarkdown(), picked ? 'selection' : 'document');
  });
  useEffect(() => {
    if (!editor || !raw) return;
    if (!markdownSource.current) showMarkdown();
    const onChange = ({ transaction }: { transaction: { docChanged: boolean } }) => { if (transaction.docChanged && !applying.current && !markdownTimer.current) showMarkdown(); };
    editor.on('transaction', onChange);
    return () => { editor.off('transaction', onChange); };
  }, [editor, raw]);
  useEffect(() => () => { if (markdownTimer.current) applyMarkdown(); }, [editor]);
  const createTask = () => {
    const picked = editor && selectionTask(editor, taskMentions);
    if (!picked) return;
    openQuick('todo', { ...textTaskDraft(picked.text), pending: aiTextDraft(getIntegrationsSource(), picked.text, title.trim() || t('docs.untitled')), onCreated: picked.place });
  };
  const actions: MenuAction[][] = [
    [{ label: t('docs.duplicate'), icon: duplicateIcon, run: onSaveCopy }, { label: t('docs.copyText'), icon: copyIcon, run: () => {
      if (!editor) return;
      void navigator.clipboard.writeText(`${title.trim() || t('docs.untitled')}\n\n${editor.getText({ blockSeparator: '\n\n' })}`).then(() => toast(t('docs.copiedText'), false, 'success'), () => toast(t('docs.copyTextFailed'), false, 'error'));
    } }, { label: t('docs.copyMarkdown'), icon: markdownIcon, run: () => copyMarkdown(wholeMarkdown(), 'document') }],
    [{ label: t('settings.delete'), icon: trashIcon, danger: true, run: onDelete }],
  ];
  return <div className="docs-editor-shell" onKeyDown={(event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') { event.preventDefault(); void save.flush(); }
  }}>
    <div className="vh">
      {crumbs(title.trim() || t('docs.untitled'))}
      <span className="sp" />
      <span className="docs-edited" title={slow ? t(onThis('docs.waitingSync', 'docs.waitingSyncPc', 'docs.waitingSyncComputer')) : new Date(document.updatedAt).toLocaleString(locale())}>{save.state === 'error' ? t('docs.notSaved') : slow ? t(onThis('docs.savedOnMac', 'docs.savedOnPc', 'docs.savedOnComputer')) : t('docs.edited', { when: save.dirty ? t('time.justNow') : since(document.updatedAt, now) })}</span>
      <MarkdownToggle raw={raw} onToggle={toggleRaw} />
      <button className="btn ghost icon" aria-label={tr('docs.actions')} aria-haspopup="menu" disabled={busy} onClick={(event) => onMenu(event, actions)}>{I.dots}</button>
    </div>
    {children}
    {raw && markdownError && <div className="docs-alert" role="alert"><span>This Markdown can’t be saved yet: {markdownError}</span></div>}
    {(save.error || contentError || recoveryError) && <div className="docs-alert" role="alert"><span>{contentError || (save.error ? documentError(save.error) : t('docs.recoveryOff'))}</span><button onClick={() => void save.flush()} disabled={!!contentError}>{t('docs.retrySave')}</button><button onClick={() => setConfirmReload(true)}>{t('docs.reloadLatest')}</button></div>}
    {confirmReload && <div className="docs-alert" role="alert"><span>{t('docs.discardAsk')}</span><button onClick={reload}>{t('docs.discardReload')}</button><button onClick={() => setConfirmReload(false)}>{t('docs.keepEditing')}</button></div>}
    <div className="docs-canvas" ref={canvas} onScroll={(event) => { if (place.current) place.current.scroll = event.currentTarget.scrollTop; }} onContextMenu={(event) => {
      const copying = editor && !raw && !editor.state.selection.empty && (event.target as Element).closest('.docs-prose') ? selectionCopy(editor, () => markdownOpts && copyMarkdown(selectionMarkdown(editor, markdownOpts), 'selection')) : null;
      if ((event.target as Element).closest('.docs-prose td,.docs-prose th') && editor) {
        if (!copying) {
          const at = editor.view.posAtCoords({ left: event.clientX, top: event.clientY });
          if (at) editor.commands.setTextSelection(at.pos);
        }
        return onMenu(event, [...(copying ? [copying] : []), BLOCK_COMMANDS.filter((item) => item.inTable).map((item) => ({ label: blockLabel(item.id, item.label), danger: item.id.startsWith('delete'), icon: <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={item.icon} /></svg>, run: () => item.run(editor) }))]);
      }
      if (copying) return onMenu(event, [copying]);
      if (!(event.target as Element).closest('textarea,.docs-prose')) onMenu(event, actions);
    }}>
      <article className="docs-page">
        <textarea ref={titleField} className="docs-title" aria-label={t('docs.documentTitle')} placeholder={t('docs.untitled')} rows={1} maxLength={MAX_DOCUMENT_TITLE} value={title} onChange={(event) => { const value = event.target.value.replace(/\s*\n\s*/g, ' '); setTitle(value); save.change({ ...save.current, title: value }); }} onBlur={() => void save.flush()} onKeyDown={(event) => { if (event.key === 'Enter' && editor) { event.preventDefault(); editor.view.dom.focus(); editor.commands.focus('start'); } }} />
        <div className="docs-meta">{folder && <><i style={{ '--c': folderColour(folder._id) } as React.CSSProperties} />{folder.name}<span aria-hidden="true">·</span></>}{t('docs.edited', { when: save.dirty ? t('time.justNow') : since(document.updatedAt, now) })}</div>
        {raw && <MarkdownText value={markdown} field={markdownField} onChange={(value) => {
          setMarkdown(value);
          markdownText.current = value;
          clearTimeout(markdownTimer.current);
          markdownTimer.current = setTimeout(applyMarkdown, 400);
        }} />}
        <div hidden={raw}><SubPages.Provider value={subPages}><EditorContent editor={editor} /></SubPages.Provider></div>
      </article>
    </div>
    {editor && !raw && <FormatBubble editor={editor} linkOpen={linkOpen} setLinkOpen={setLinkOpen} onCreateTask={createTask} />}
    {slash && editor && !raw && <SlashMenu editor={editor} slash={slash} />}
    {mention && editor && !raw && <MentionMenu editor={editor} mention={mention} />}
  </div>;
});

/** A Markdown file opened from Finder, in the same page as a Kepler document. It lives on this Mac only: edits save back to the file, and a change another app makes reloads it, or asks when you've edited too. */
function FileDocument({ path, onClose }: { path: string; onClose: () => void }): ReactElement {
  const t = useT();
  const [file, setFile] = useState<{ text: string; mtime: number } | { error: string } | null>(null);
  useEffect(() => {
    let live = true;
    setFile(null);
    void bridge.readMarkdownFile(path).then((read) => { if (live) setFile(read.ok ? { text: read.text, mtime: read.mtime } : { error: read.error }); });
    return () => { live = false; };
  }, [path]);
  const crumbs = <span className="vt crumbs docs-crumbs"><button className="crumb" onClick={onClose}>{t('docs.title')}</button><span className="crumb-sep">{I.right}</span><span className="docs-crumb-title" title={path}>{fileName(path)}</span></span>;
  if (!file || 'error' in file) return <><div className="vh">{crumbs}</div>{file ? <div className="docs-empty"><p>{file.error}</p><button className="btn" onClick={onClose}>{t('docs.back')}</button></div> : <div className="docs-canvas"><article className="docs-page docs-loading" aria-busy="true" aria-label={t('docs.openingFile')}><span className="docs-skel" /><span className="docs-skel" /><span className="docs-skel" /></article></div>}</>;
  return <FileEditor key={path} path={path} initial={file} crumbs={crumbs} />;
}

type FileState = 'saved' | 'pending' | 'saving' | 'error';
const SAVE_MS = 500;

function FileEditor({ path, initial, crumbs }: { path: string; initial: { text: string; mtime: number }; crumbs: ReactElement }): ReactElement {
  const t = useT();
  const name = fileName(path);
  const [slash, setSlash] = useState<SlashState | null>(null), [linkOpen, setLinkOpen] = useState(false);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [state, setState] = useState<FileState>('saved'), [error, setError] = useState<string | null>(null);
  const [changed, setChanged] = useState<{ text: string | null; mtime: number } | null>(null);
  const extensions = useMemo(() => documentExtensions(setSlash, { markdownFile: true, blockHandles: true, onLinkKey: () => setLinkOpen(true) }), []);
  const options = useMemo(() => markdownOptions(getSchema(extensions), 'file'), [extensions]);
  /** The file's text as Kepler has it (always \n line endings), what's on disk, and the blocks the editor was last loaded from. */
  const format = useRef(fileFormat(initial.text)), text = useRef(plainText(initial.text)), disk = useRef({ text: text.current, mtime: initial.mtime });
  const [first] = useState(() => parseMarkdown(text.current, options));
  const source = useRef<MarkdownSource>(first.source), shown = useRef(text.current), loading = useRef(false);
  const [markdown, setMarkdown] = useState(text.current);
  const field = useRef<HTMLTextAreaElement>(null), timer = useRef<ReturnType<typeof setTimeout>>(undefined), writing = useRef(false);
  const editor = useEditor({
    extensions,
    content: first.doc,
    editorProps: { attributes: { class: 'docs-prose', role: 'textbox', 'aria-label': tr('docs.content'), 'aria-multiline': 'true', spellcheck: 'true' } },
    onUpdate: ({ editor: instance, transaction }) => {
      if (!transaction.docChanged || loading.current) return;
      text.current = shown.current = serializeMarkdown(instance.getJSON() as MdNode, options, source.current);
      schedule();
    },
    onBlur: ({ editor: instance }) => { exitSuggestion(instance.view, slashKey); void save(); },
  }, []);
  /** Puts `next` in the editor without an undo step or a save. */
  const load = (next: string) => {
    const parsed = parseMarkdown(next, options, source.current);
    source.current = parsed.source;
    shown.current = next;
    if (!editor) return;
    loading.current = true;
    try { showVersion(editor, parsed.doc as Record<string, unknown>); } finally { loading.current = false; }
  };
  const schedule = () => {
    setState('pending');
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void save(), SAVE_MS);
  };
  /** Writes what changed, one save at a time; when another app changed the file first, asks instead of overwriting it. */
  const save = async (base = disk.current.mtime): Promise<void> => {
    clearTimeout(timer.current);
    if (writing.current) return;
    const next = text.current;
    if (next === disk.current.text && base === disk.current.mtime) { setState('saved'); return; }
    writing.current = true;
    setState('saving');
    const result = await bridge.writeMarkdownFile(path, formatted(next, format.current), base);
    writing.current = false;
    if (result.ok) {
      disk.current = { text: next, mtime: result.mtime };
      setError(null);
      if (text.current !== next) return void save();
      setState('saved');
    } else if (result.conflict) {
      setChanged({ text: plainText(result.text), mtime: result.mtime });
      setState('error');
    } else {
      setError(result.error);
      setState('error');
    }
  };
  const reload = (next: string, mtime: number) => {
    clearTimeout(timer.current);
    text.current = next;
    disk.current = { text: next, mtime };
    setMarkdown(next);
    load(next);
    setChanged(null);
    setError(null);
    setState('saved');
  };
  useEffect(() => bridge.watchMarkdownFile(path, (file) => {
    if (file.text === null) { setChanged({ text: null, mtime: 0 }); return; }
    const incoming = plainText(file.text);
    if (incoming === disk.current.text || incoming === text.current) { disk.current = { text: incoming, mtime: file.mtime }; return; }
    if (text.current === disk.current.text && !writing.current) {
      format.current = fileFormat(file.text);
      reload(incoming, file.mtime);
      toast(tNode(tr, 'docs.file.reloaded', 'name', <b>{name}</b>), false, 'info');
    } else setChanged({ text: incoming, mtime: file.mtime });
  }), [path, editor]);
  useEffect(() => {
    const leave = () => void save();
    globalThis.addEventListener('beforeunload', leave);
    return () => { globalThis.removeEventListener('beforeunload', leave); void save(); };
  }, []);
  const copy = () => {
    const picked = raw ? fieldSelection(field.current) : editor ? selectionMarkdown(editor, options) : '';
    copyMarkdown(picked || text.current, picked ? 'selection' : 'document');
  };
  const [raw, toggle] = useMarkdownMode((next) => {
    if (next) setMarkdown(text.current);
    else if (text.current !== shown.current) load(text.current);
  }, copy);
  const onMenu: OpenMenu = (event, sections) => {
    event.preventDefault();
    event.stopPropagation();
    const trigger = event.type === 'contextmenu' ? null : event.currentTarget, rect = trigger?.getBoundingClientRect();
    setMenu((was) => (trigger && was?.trigger === trigger ? null : { x: rect ? rect.right - 200 : event.clientX, y: rect ? rect.bottom + 4 : event.clientY, sections, trigger }));
  };
  const actions: MenuAction[][] = [
    [{ label: t('docs.copyText'), icon: copyIcon, run: () => void navigator.clipboard.writeText(raw || !editor ? text.current : editor.getText({ blockSeparator: '\n\n' })).then(() => toast(t('docs.copiedText'), false, 'success'), () => toast(t('docs.copyTextFailed'), false, 'error')) },
      { label: t('docs.copyMarkdown'), icon: markdownIcon, run: () => copyMarkdown(text.current, 'document') }],
    [{ label: revealLabel('Show'), icon: folderIcon, run: () => bridge.revealMarkdownFile(path) }],
  ];
  const where = path.slice(0, path.length - name.length - 1).replace(/^\/(Users|home)\/[^/]+/, '~') || '/';
  const status = t(state === 'error' ? 'docs.notSaved' : state === 'saved' ? 'docs.file.saved' : 'docs.file.saving');
  return <div className="docs-editor-shell" onKeyDown={(event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') { event.preventDefault(); void save(); }
  }}>
    <div className="vh">
      {crumbs}
      <span className="sp" />
      <span className="docs-edited" title={path}>{status}</span>
      <MarkdownToggle raw={raw} onToggle={toggle} />
      <button className="btn ghost icon" aria-label={tr('docs.actions')} aria-haspopup="menu" onClick={(event) => onMenu(event, actions)}>{I.dots}</button>
    </div>
    {error && <div className="docs-alert" role="alert"><span>{t('docs.file.saveFailed', { name, error })}</span><button onClick={() => void save()}>{t('docs.retrySave')}</button></div>}
    {changed && <div className="docs-alert" role="alert">{changed.text === null
      ? <><span>{t('docs.file.gone', { name })}</span><button onClick={() => { setChanged(null); void save(0); }}>{t('docs.file.saveAgain')}</button></>
      : <><span>{t('docs.file.changed', { name })}</span><button onClick={() => reload(changed.text!, changed.mtime)}>{t('docs.file.reload')}</button><button onClick={() => { setChanged(null); void save(changed.mtime); }}>{t('docs.file.keepMine')}</button></>}</div>}
    <div className="docs-canvas" onContextMenu={(event) => {
      const target = event.target as Element;
      if (!raw && editor && target.closest('.docs-prose') && !editor.state.selection.empty) return onMenu(event, [selectionCopy(editor, () => copyMarkdown(selectionMarkdown(editor, options), 'selection'))]);
      if (!target.closest('textarea,.docs-prose')) onMenu(event, actions);
    }}>
      <article className="docs-page docs-file">
        <h1 className="docs-title" title={path}>{name.replace(/\.(md|markdown)$/i, '')}</h1>
        <div className="docs-meta" title={path}>{where}<span aria-hidden="true">·</span>{t('docs.file.markdown')}</div>
        {raw && <MarkdownText value={markdown} field={field} onChange={(value) => { setMarkdown(value); text.current = value; schedule(); }} />}
        <div hidden={raw}><EditorContent editor={editor} /></div>
      </article>
    </div>
    {editor && !raw && <FormatBubble editor={editor} linkOpen={linkOpen} setLinkOpen={setLinkOpen} />}
    {slash && editor && !raw && <SlashMenu editor={editor} slash={slash} />}
    {menu && <DocumentMenu menu={menu} onClose={() => setMenu(null)} />}
  </div>;
}

/** Right-click on selected text: Copy, and Copy as Markdown. */
function selectionCopy(editor: Editor, asMarkdown: () => void): MenuAction[] {
  return [
    { label: tr('docs.copy'), icon: I.copy, run: () => { editor.commands.focus(); globalThis.document.execCommand('copy'); } },
    { label: tr('docs.copyMarkdown'), icon: markdownIcon, run: asMarkdown },
  ];
}
