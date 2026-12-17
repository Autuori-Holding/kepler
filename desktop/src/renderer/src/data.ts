// The Convex connection: the snapshot from its split queries, ops that apply the shared rules optimistically,
// and the undo stack.
import type { ConvexReactClient } from 'convex/react';
import { useSyncExternalStore, type ReactNode } from 'react';
import { api } from '../../../convex/_generated/api';
import type { Id } from '../../../convex/_generated/dataModel';
import { Model } from '../../shared/model';
import type { Op } from '../../shared/ops';
import { errorText, opCall, optimisticOp, optimisticOps, optimisticProject, optimisticTag, projectCall, remapEntries, restoreLocal, tagCall, watchSnapshot, type BatchOp, type OpReturn, type ProjectCall, type TagCall, type UndoEntry } from '../../shared/sync';
import type { Snapshot } from '../../shared/types';
import type { AgentConn } from '../../shared/agentClient';
import { holdClient } from '../../shared/convexClient';
import { getUI, invalidateToastUndo, setUI, toast } from './store';
import { readyFile } from './attachFiles';
import { mediaTypeOf } from '../../shared/uploads';
import { storableType, UNSTORABLE } from '../../shared/documentContent';
import { bridge } from './platform';
import { t } from '../../shared/i18n';

export { errorText, type OpReturn };

let client: ConvexReactClient | null = null;
let release: (() => void) | null = null;
let unwatch: (() => void) | null = null;
let connectedUrl = '';
let agentConn: AgentConn | null = null;
let model = Model.empty();
let conn: { ready: boolean; error: string | null } = { ready: false, error: null };
const listeners = new Set<() => void>();
const emit = () => {
  for (const l of listeners) l();
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};

export const getModel = (): Model => model;
export const useModel = (): Model => useSyncExternalStore(subscribe, getModel);
export { subscribe as subscribeModel };
export const getConn = (): { ready: boolean; error: string | null } => conn;
export const useConn = (): { ready: boolean; error: string | null } => useSyncExternalStore(subscribe, getConn);
const getAgentConn = (): AgentConn | null => agentConn;
/** The connection Kepler Agent uses: the same client, so its edits land in this window's snapshot. */
export const useAgentConn = (): AgentConn | null => useSyncExternalStore(subscribe, getAgentConn);

/** The window's Convex client, for the screens that call functions of their own (Settings → Account). */
export const getClient = (): ConvexReactClient | null => client;

/** Waits up to `ms` for this window's changes to reach Convex. Answers whether nothing is left in flight. */
export async function settled(ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (client?.connectionState().hasInflightRequests) {
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
  return true;
}

/**
 * Connects to Convex and keeps the snapshot (with any pending optimistic updates) in `model`. `signedIn` signs the
 * connection in to this Mac's Kepler account with tokens from the main process.
 */
export function connect(url: string, signedIn = false): void {
  unwatch?.();
  release?.();
  if (url !== connectedUrl) {
    model = Model.empty();
    UNDO.length = 0;
    invalidateToastUndo();
    emit();
  }
  connectedUrl = url;
  ({ client, release } = holdClient(url));
  if (signedIn) client.setAuth(({ forceRefreshToken }) => bridge.authToken(forceRefreshToken));
  else client.clearAuth();
  agentConn = { client };
  conn = { ready: false, error: null };
  const watching = client;
  unwatch = watchSnapshot(
    (query, args) => watching.watchQuery(query, args),
    (snap) => {
      model = new Model(snap as Snapshot);
      if (!conn.ready || conn.error) conn = { ready: true, error: null };
      emit();
    },
    (e) => {
      conn = { ready: conn.ready, error: errorText(e) };
      emit();
    },
  );
  client.mutation(api.data.init, {}).catch((e: unknown) => {
    conn = { ready: conn.ready, error: errorText(e) };
    emit();
  });
}

/** Runs an op now (optimistically) without recording it for undo. */
/** Uploads an image to Convex storage and answers with its public URL, for descriptions and documents. */
export async function uploadImage(picked: File): Promise<string> {
  if (!client) throw new Error(t('shell.notConnected'));
  const file = await readyFile('docs', picked).catch(() => picked);
  if (!storableType(mediaTypeOf(file))) throw new Error(UNSTORABLE);
  const url = await client.mutation(api.files.uploadUrl, {});
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': mediaTypeOf(file) }, body: file });
  if (!res.ok) throw new Error(t('shell.uploadFailed'));
  const { storageId } = (await res.json()) as { storageId: Id<'_storage'> };
  return client.action(api.files.fileUrl, { storageId });
}

export function run(op: Op): Promise<OpReturn> {
  if (!client) return Promise.reject(new Error(t('shell.notConnected')));
  invalidateToastUndo();
  const { ref, args } = opCall(op);
  return client.mutation(ref, args, { optimisticUpdate: optimisticOp(op) });
}

interface UndoItem {
  entries: UndoEntry[] | null;
  ready: Promise<void>;
  /** Undo for changes outside Kepler's own tables (Google Calendar edits); resolves false when it failed. */
  revert?: () => Promise<boolean>;
}
const UNDO: UndoItem[] = [];

/** Runs an undoable op (the mockup's commit()), optionally with a toast. */
export function act(op: Op, msg?: ReactNode): Promise<OpReturn | null> {
  const p = run(op);
  const item: UndoItem = { entries: null, ready: Promise.resolve() };
  item.ready = p.then(
    (r) => {
      item.entries = r.undo;
    },
    () => undefined,
  );
  UNDO.push(item);
  if (UNDO.length > 80) UNDO.shift();
  if (msg) toast(msg, true);
  return p.catch((e: unknown) => {
    invalidateToastUndo();
    toast(errorText(e), false, 'error');
    return null;
  });
}

/** Runs several ops as one undoable step: one toast, one ⌘Z. */
export function actMany(ops: Op[], msg?: ReactNode): Promise<(OpReturn | null)[]> {
  if (ops.length === 1) return act(ops[0], msg).then((r) => [r]);
  const ps = ops.map((op) => run(op));
  const item: UndoItem = { entries: null, ready: Promise.resolve() };
  item.ready = Promise.allSettled(ps).then((rs) => {
    item.entries = rs.flatMap((r) => (r.status === 'fulfilled' ? r.value.undo : []));
  });
  UNDO.push(item);
  if (UNDO.length > 80) UNDO.shift();
  if (msg) toast(msg, true);
  return Promise.all(
    ps.map((p) =>
      p.catch((e: unknown) => {
        toast(errorText(e), false, 'error');
        return null;
      }),
    ),
  );
}

/** A bulk action on picked rows: every edit in one tasks:batch mutation, one toast, one ⌘Z. */
export function actBatch(ops: BatchOp[], msg?: ReactNode): Promise<OpReturn | null> {
  if (!client) return Promise.resolve(null);
  if (!ops.length) return Promise.resolve(null);
  invalidateToastUndo();
  const p = client.mutation(api.tasks.batch, { ops }, { optimisticUpdate: optimisticOps(ops) });
  const item: UndoItem = { entries: null, ready: Promise.resolve() };
  item.ready = p.then(
    (r) => {
      item.entries = r.undo;
    },
    () => undefined,
  );
  UNDO.push(item);
  if (UNDO.length > 80) UNDO.shift();
  if (msg) toast(msg, true);
  return p.catch((e: unknown) => {
    invalidateToastUndo();
    toast(errorText(e), false, 'error');
    return null;
  });
}

function applyRemap(remap: Record<string, string>) {
  if (!Object.keys(remap).length) return;
  const m = (id: string) => remap[id] ?? id;
  for (const item of UNDO) item.entries = remapEntries(item.entries, remap);
  const ui = getUI();
  setUI({ sel: ui.sel ? { ...ui.sel, id: m(ui.sel.id) } : null, detail: ui.detail ? m(ui.detail) : null, project: ui.project ? m(ui.project) : null });
}

/** Adds an action taken in another Kepler window to this window's undo stack. */
export function pushUndo(entries: UndoEntry[]): void {
  invalidateToastUndo();
  UNDO.push({ entries, ready: Promise.resolve() });
  if (UNDO.length > 80) UNDO.shift();
}

/** Records an undo step that runs `revert` instead of restoring documents. Returns a function that forgets it again. */
export function pushUndoStep(revert: () => Promise<boolean>): () => void {
  invalidateToastUndo();
  const item: UndoItem = { entries: null, ready: Promise.resolve(), revert };
  UNDO.push(item);
  if (UNDO.length > 80) UNDO.shift();
  return () => {
    const i = UNDO.indexOf(item);
    if (i >= 0) UNDO.splice(i, 1);
  };
}

/** ⌘Z: puts back the documents the latest action changed. */
export async function undo(): Promise<boolean> {
  invalidateToastUndo();
  const item = UNDO.pop();
  if (!item || !client) {
    toast(t('shell.nothingToUndo'));
    return false;
  }
  await item.ready;
  if (item.revert) {
    const ok = await item.revert();
    if (ok) toast(t('shell.undone'), false, 'success');
    return ok;
  }
  const entries = item.entries;
  if (!entries) {
    toast(t('shell.nothingToUndo'));
    return false;
  }
  const p = client.mutation(api.undo.restore, { entries }, { optimisticUpdate: (store) => restoreLocal(store, entries) });
  try {
    applyRemap((await p).remap);
    toast(t('shell.undone'), false, 'success');
  } catch (e) {
    toast(errorText(e), false, 'error');
    return false;
  }
  return true;
}

/** Project create, edit and delete: applied optimistically and undoable with ⌘Z. */
export async function projectAct(call: ProjectCall, msg?: ReactNode): Promise<string | null> {
  if (!client) return null;
  invalidateToastUndo();
  const item: UndoItem = { entries: null, ready: Promise.resolve() };
  UNDO.push(item);
  if (UNDO.length > 80) UNDO.shift();

  try {
    const { ref, args } = projectCall(call);
    const p = client.mutation(ref, args, { optimisticUpdate: optimisticProject(call) });
    item.ready = p.then(
      (r) => {
        item.entries = r.undo;
      },
      () => undefined,
    );
    const r = await p;
    if (msg) toast(msg, true);
    return r.id ?? null;
  } catch (e) {
    toast(errorText(e), false, 'error');
    return null;
  }
}

/** Tag create, edit and delete: applied optimistically and undoable with ⌘Z. Rejections come back as the error text. */
export async function tagAct(call: TagCall, msg?: ReactNode): Promise<{ id: string | null; error: string | null }> {
  if (!client) return { id: null, error: t('shell.notConnected') };
  invalidateToastUndo();
  const item: UndoItem = { entries: null, ready: Promise.resolve() };
  UNDO.push(item);
  if (UNDO.length > 80) UNDO.shift();

  const { ref, args } = tagCall(call);
  try {
    const p = client.mutation(ref, args, { optimisticUpdate: optimisticTag(call) });
    item.ready = p.then(
      (r) => {
        item.entries = r.undo;
      },
      () => undefined,
    );
    const r = await p;
    if (msg) toast(msg, true);
    return { id: r.id ?? null, error: null };
  } catch (e) {
    const i = UNDO.indexOf(item);
    if (i >= 0) UNDO.splice(i, 1);
    return { id: null, error: errorText(e) };
  }
}
