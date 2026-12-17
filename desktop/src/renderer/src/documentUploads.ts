// Pictures and files pasted, dropped or picked into a document on the Mac belong to the document, not to its editor,
// as on the phone since #293. An upload carries on when you leave the document: it lands where it was pasted while the
// document is open, and at the end of the saved document when it isn't (appendBlock). Until it lands its bytes are
// kept in IndexedDB, so a quit or relaunch starts it again. Offline it waits with "Waiting to upload", and one that
// fails stays in its document as a placeholder with Retry and Remove.
import type { Editor } from '@tiptap/core';
import { appendBlock, attachmentNode, MAX_FILE_BYTES, parseDocument } from '../../shared/documentContent';
import { documentError, type DocumentsSource } from '../../shared/documents';
import { newRequestId } from '../../shared/newChat';
import { mediaTypeOf } from '../../shared/uploads';
import { uploadImage } from './data';
import { uploadsKey, uploadWidget } from './documentEditor';
import { onThis } from './platform';
import { toast } from './store';
import { t } from '../../shared/i18n';

interface Saved { id: string; scope: string; docId: string; file: File }
interface Job extends Saved { error?: string; slow?: boolean; views: Set<HTMLElement>; previews: string[] }

const jobs = new Map<string, Job>();
const running = new Set<string>();
/** The editor showing each document (by scope and id), and the connection for each scope. */
const editors = new Map<string, Editor>();
const sources = new Map<string, DocumentsSource>();
const keyOf = (job: { scope: string; docId: string }) => `${job.scope}\n${job.docId}`;
const SLOW_MS = 2500, MAX_CONFLICTS = 5;
const CONFLICT = /changed in another window/;
class Gone extends Error {}

/* ---------- copies in IndexedDB ---------- */

const STORE = 'uploads';
let opened: Promise<IDBDatabase> | null = null;
function idb<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  opened ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('kepler-document-uploads', 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return opened.then((db) => new Promise<T>((resolve, reject) => {
    const req = run(db.transaction(STORE, mode).objectStore(STORE));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }));
}

/* ---------- placeholders ---------- */

const button = (label: string, onClick: () => void) => {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = label;
  b.onmousedown = (event) => event.preventDefault();
  b.onclick = onClick;
  return b;
};

function render(job: Job): void {
  const name = job.file.name || t('docs.block.file');
  for (const box of job.views) {
    box.classList.toggle('failed', !!job.error);
    box.setAttribute('aria-label', job.error ? t('docs.upload.failedName', { name }) : t('docs.uploading', { name }));
    const note = box.querySelector('.doc-upload-note')!;
    if (job.error) note.replaceChildren(t('docs.upload.failed', { error: job.error }), button(t('docs.upload.retry'), () => void run(job)), button(t('settings.remove'), () => forget(job)));
    else if (job.slow) note.replaceChildren(t(onThis('docs.upload.waiting', 'docs.upload.waitingPc', 'docs.upload.waitingComputer')), button(t('settings.remove'), () => forget(job)));
    else note.replaceChildren();
  }
}

/** A placeholder for the upload: the picture itself, faded (or the file's name), and what's happening to it once that takes more than a moment. */
function view(job: Job): HTMLElement {
  const box = document.createElement('span');
  box.className = 'doc-uploading';
  box.contentEditable = 'false';
  box.setAttribute('role', 'group');
  if (job.file.type.startsWith('image/')) {
    const preview = document.createElement('img');
    preview.src = URL.createObjectURL(job.file);
    preview.alt = '';
    job.previews.push(preview.src);
    box.append(preview);
  } else box.textContent = job.file.name || t('docs.block.file');
  const note = document.createElement('span');
  note.className = 'doc-upload-note';
  note.setAttribute('aria-live', 'polite');
  box.append(note);
  job.views.add(box);
  render(job);
  return box;
}

/* ---------- uploads ---------- */

/** Lets go of an upload that landed or was removed: its copy, its placeholder and its previews. */
function forget(job: Job): void {
  jobs.delete(job.id);
  void idb('readwrite', (s) => s.delete(job.id)).catch(() => undefined);
  const editor = editors.get(keyOf(job));
  if (editor && !editor.isDestroyed) editor.view.dispatch(editor.state.tr.setMeta(uploadsKey, { remove: job.id }));
  for (const url of job.previews) URL.revokeObjectURL(url);
  job.views.clear();
}

/** Adds the block at the end of the saved document, against the newest version this Mac has, and again on the next one while another save gets there first. Answers the document's title. */
function append(source: DocumentsSource, id: string, node: Record<string, unknown>): Promise<string> {
  return new Promise((resolve, reject) => {
    let latest: { title: string; content: string; revision: number } | null = null, tried = -1, conflicts = 0, busy = false, done = false;
    let off: (() => void) | undefined;
    const finish = (error: unknown, title = '') => {
      done = true;
      off?.();
      if (error) reject(error);
      else resolve(title);
    };
    const attempt = async () => {
      if (done || busy || !latest || latest.revision <= tried) return;
      const doc = latest;
      busy = true;
      tried = doc.revision;
      try {
        await source.update(id, { title: doc.title, content: JSON.stringify(appendBlock(parseDocument(doc.content), node)) }, doc.revision);
        finish(null, doc.title);
      } catch (error) {
        if (!CONFLICT.test(documentError(error)) || ++conflicts >= MAX_CONFLICTS) finish(error);
      } finally {
        busy = false;
        void attempt();
      }
    };
    off = source.watch(id, (document, error) => {
      if (done) return;
      if (!document) return finish(error ? new Error(error) : new Gone('its document was deleted'));
      latest = document;
      void attempt();
    });
    if (done) off();
  });
}

/** Puts the uploaded block where its placeholder is in the open document, or at the end of the saved one. Answers the saved document's title, or null when it went into the editor. */
async function land(job: Job, node: Record<string, unknown>): Promise<string | null> {
  const editor = editors.get(keyOf(job));
  if (editor && !editor.isDestroyed && editor.isEditable) {
    const held = uploadsKey.getState(editor.state)?.find(undefined, undefined, (spec) => spec.id === job.id)[0];
    editor.chain().command(({ tr }) => { tr.setMeta(uploadsKey, { remove: job.id }); return true; })
      .insertContentAt(held?.from ?? editor.state.doc.content.size, node, { updateSelection: false }).run();
    return null;
  }
  const source = sources.get(job.scope);
  if (!source) throw new Error(t('docs.upload.notConnected'));
  return append(source, job.docId, node);
}

async function run(job: Job): Promise<void> {
  if (running.has(job.id) || !jobs.has(job.id)) return;
  running.add(job.id);
  const name = job.file.name || t('docs.block.file');
  job.error = undefined;
  job.slow = false;
  render(job);
  const slow = setTimeout(() => { job.slow = true; render(job); }, SLOW_MS);
  try {
    const src = await uploadImage(job.file), mime = mediaTypeOf(job.file);
    if (mime.startsWith('image/')) {
      const loading = new globalThis.Image();
      loading.src = src;
      await loading.decode().catch(() => undefined);
    }
    if (!jobs.has(job.id)) return;
    const title = await land(job, attachmentNode(src, { name, mime, size: job.file.size }));
    forget(job);
    if (title !== null) toast(t('docs.upload.added', { name, title: title.trim() || t('docs.untitled') }), false, 'success');
  } catch (error) {
    if (!jobs.has(job.id)) return;
    if (error instanceof Gone) {
      forget(job);
      toast(t('docs.upload.addFailed', { name, error: error.message }), false, 'error');
      return;
    }
    job.error = error instanceof TypeError ? t('docs.upload.dropped') : documentError(error);
    if (!editors.has(keyOf(job))) toast(t('docs.upload.failedWaits', { name, error: job.error }), false, 'error');
  } finally {
    clearTimeout(slow);
    running.delete(job.id);
    job.slow = false;
    render(job);
  }
}

/** Starts uploading files added to a document, each kept on this Mac until it lands; answers their placeholders. Files over 50 MB are refused. */
export function startUploads(source: DocumentsSource, docId: string, files: File[]): { id: string; dom: HTMLElement }[] {
  sources.set(source.scope, source);
  return files.flatMap((file) => {
    if (file.size > MAX_FILE_BYTES) {
      toast(t('docs.upload.tooLarge', { name: file.name || t('docs.block.file') }), false, 'error');
      return [];
    }
    const job: Job = { id: newRequestId(), scope: source.scope, docId, file, views: new Set(), previews: [] };
    jobs.set(job.id, job);
    void idb('readwrite', (s) => s.put({ id: job.id, scope: job.scope, docId, file } satisfies Saved, job.id)).catch(() => undefined);
    const dom = view(job);
    void run(job);
    return [{ id: job.id, dom }];
  });
}

/** The editor shows this document: uploads for it land there, and ones still on their way show their placeholders at its end. Answers the cleanup. */
export function showUploads(editor: Editor, source: DocumentsSource, docId: string): () => void {
  const key = keyOf({ scope: source.scope, docId });
  sources.set(source.scope, source);
  editors.set(key, editor);
  const waiting = [...jobs.values()].filter((job) => keyOf(job) === key);
  for (const job of waiting) for (const box of job.views) if (!box.isConnected) job.views.delete(box);
  if (waiting.length) {
    const at = editor.state.doc.content.size;
    editor.view.dispatch(editor.state.tr.setMeta(uploadsKey, { add: waiting.map((job, index) => uploadWidget(at, job.id, view(job), index - waiting.length)) }));
  }
  return () => {
    if (editors.get(key) === editor) editors.delete(key);
  };
}

/** After a relaunch: the uploads this Mac hadn't finished for the source's documents start again. */
export function resumeUploads(source: DocumentsSource): void {
  sources.set(source.scope, source);
  void idb<Saved[]>('readonly', (s) => s.getAll()).then((saved) => {
    for (const item of saved) {
      if (item.scope !== source.scope || jobs.has(item.id) || !(item.file instanceof Blob)) continue;
      const job: Job = { ...item, views: new Set(), previews: [] };
      jobs.set(job.id, job);
      void run(job);
    }
  }, () => undefined);
}
