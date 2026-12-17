// A chat composer's attachments on the Mac, like Capy's: the paperclip, a drop or a paste adds files of any kind the
// target takes, each uploads at once (granted by the agent or Capy, PUT from the main process) with its progress on the
// chip, and a chip can be removed or retried. HEIC (and AVIF for a Captain) is converted to JPEG first. A photo or
// video shows itself, a PDF its first page, anything else its name, size and kind; clicking one of those opens it in
// the Mac's own app. The composer sends only once every chip has its id.
// The chips belong to the conversation's draft (drafts.ts), not to the composer: switching chats or screens keeps
// them, an upload keeps running while you're elsewhere, and the bytes are copied to IndexedDB (within COPY_BUDGET)
// so the chips, their previews and an unfinished upload come back after a relaunch.
import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type Dispatch, type ReactElement, type SetStateAction } from 'react';
import { copiesToKeep, draftFileIds, useDraft, type DraftFile } from '../../shared/drafts';
import { newRequestId } from '../../shared/newChat';
import type { LocalMedia } from '../../shared/outbox';
import { fileLabel, fileSize, grantUpload, mediaTypeOf, postedId, uploadRoom, uploadType, type Upload, type UploadTarget } from '../../shared/uploads';
import { FileTile, openFile, pdfThumb, readyFile } from './attachFiles';
import { drafts } from './drafts';
import { I } from './icons';
import { Lightbox } from './Inbox';
import { integrationError, type IntegrationsSource } from './integrationsData';
import { bridge, onThis } from './platform';
import { toast } from './store';
import { t } from '../../shared/i18n';
import { useT } from '../../shared/i18n/react';
import './uploads.css';

export interface Uploads {
  list: Upload[];
  /** Local object URLs for image and video chips, by upload id. */
  previews: Record<string, string>;
  add(files: FileList | File[]): void;
  remove(id: string): void;
  retry(id: string): void;
  /** Replaces the chips: [] after a send, or the sent ones put back when it fails. */
  set: Dispatch<SetStateAction<Upload[]>>;
}

/** Previews of files that went out with a message: the message keeps showing them, so they outlive the composer. */
const kept = new Set<string>();
export const keepPreview = (url: string | undefined): void => void (url && kept.add(url));

/** Each draft attachment's bytes and preview, by id, while any draft has it. */
const blobs = new Map<string, Blob>();
const previews = new Map<string, string>();
const running = new Set<string>();

/* ---------- local copies in IndexedDB ---------- */

const STORE = 'files';
let opened: Promise<IDBDatabase> | null = null;
function idb<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  opened ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('kepler-drafts', 1);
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
/** Ids with a copy on disk; null until the copies from the last run are loaded. */
let copied: Set<string> | null = null;
let syncing = false;

/** Copies new attachments in the drafts to disk, within the budget, and deletes the copies (and bytes in memory) no draft needs. */
function syncCopies(): void {
  if (!copied || syncing) return;
  syncing = true;
  queueMicrotask(() => {
    syncing = false;
    const all = drafts.snapshot(), keep = copiesToKeep(all), live = draftFileIds(all), have = copied!;
    for (const id of have) if (!keep.has(id)) {
      have.delete(id);
      void idb('readwrite', (s) => s.delete(id)).catch(() => undefined);
    }
    for (const id of keep) {
      const blob = blobs.get(id);
      if (have.has(id) || !blob) continue;
      have.add(id);
      void idb('readwrite', (s) => s.put(blob, id)).catch(() => have.delete(id));
    }
    for (const id of blobs.keys()) if (!live.has(id) && !running.has(id)) blobs.delete(id);
  });
}

/** After a relaunch: the copies come back as bytes and previews; a draft's unfinished chip with no copy is dropped. */
async function loadCopies(): Promise<void> {
  const have = new Set<string>();
  try {
    const live = draftFileIds(drafts.snapshot());
    for (const id of (await idb('readonly', (s) => s.getAllKeys())).map(String)) {
      const blob = live.has(id) ? await idb<Blob | undefined>('readonly', (s) => s.get(id)) : undefined;
      if (!blob) {
        void idb('readwrite', (s) => s.delete(id)).catch(() => undefined);
        continue;
      }
      have.add(id);
      blobs.set(id, blob);
      setPreview(id, blob);
    }
  } catch {}
  copied = have;
  for (const [key, d] of Object.entries(drafts.snapshot())) {
    const ups = d.ups.filter((u) => u.fileId || blobs.has(u.id)), files = d.files.filter((f) => blobs.has(f.id));
    if (ups.length !== d.ups.length || files.length !== d.files.length) drafts.update(key, (cur) => ({ ...cur, ups, files }));
  }
  drafts.refresh();
  drafts.watch(syncCopies);
  syncCopies();
}
/** Loads the copies once, from the first composer: the tray and Quick add windows have none, so they never touch them. */
let loading: Promise<void> | null = null;
const loadOnce = () => void (loading ??= loadCopies());

/** A chip's picture: a photo or video as itself, a PDF as its first page (drawn a moment later). */
function setPreview(id: string, blob: Blob, then?: () => void): void {
  if (/^(image|video)\//.test(blob.type)) return void previews.set(id, URL.createObjectURL(blob));
  if (blob.type === 'application/pdf') void pdfThumb(blob).then((url) => url && blobs.has(id) && (previews.set(id, url), then?.()));
}

/** Lets go of one attachment the person removed: its bytes, its copy (on the next sync) and its preview. */
function forget(id: string): void {
  blobs.delete(id);
  const url = previews.get(id);
  if (url?.startsWith('blob:') && !kept.has(url)) URL.revokeObjectURL(url);
  previews.delete(id);
}

/** A plain chat's uploads to Convex storage, a POST from this window, so Remove can stop one. */
const posts = new Map<string, XMLHttpRequest>();
function postFile(url: string, file: Blob, id: string, onProgress: (sent: number, total: number) => void): Promise<{ ok: boolean; status: number; fileId: string | null }> {
  return new Promise((resolve) => {
    const x = new XMLHttpRequest();
    posts.set(id, x);
    x.open('POST', url);
    x.setRequestHeader('Content-Type', file.type);
    x.upload.onprogress = (e) => onProgress(e.loaded, e.total);
    x.onload = () => resolve({ ok: x.status >= 200 && x.status < 300, status: x.status, fileId: postedId(x.responseText) });
    x.onerror = x.onabort = () => resolve({ ok: false, status: 0, fileId: null });
    x.onloadend = () => posts.delete(id);
    x.send(file);
  });
}

const pasteName = (type: string) => `pasted-${Date.now()}.${type.split('/')[1]?.replace('quicktime', 'mov').replace('jpeg', 'jpg') ?? 'png'}`;

/** Uploads one chip of the draft under key; it carries on after the composer is gone, and stops once the chip is. */
async function start(key: string, target: UploadTarget, source: IntegrationsSource, u: Upload): Promise<void> {
  const file = blobs.get(u.id);
  if (!file || running.has(u.id)) return;
  running.add(u.id);
  const patch = (p: Partial<Upload> & { uploadedAt?: number }) => drafts.patchUpload(key, u.id, p);
  patch({ error: undefined, progress: 0 });
  try {
    const grant = await grantUpload(source, target, u);
    if (!drafts.hasUpload(key, u.id)) return;
    if (!grant.ok) return patch({ error: grant.message });
    const progress = (sent: number, total: number) => patch({ progress: total ? Math.min(0.99, sent / total) : 0 });
    const put = 'postUrl' in grant ? await postFile(grant.postUrl, new Blob([file], { type: u.type }), u.id, progress) : { ...(await bridge.putFile(grant.putUrl, u.type, await file.arrayBuffer(), u.id, progress)), fileId: grant.fileId };
    if (!drafts.hasUpload(key, u.id)) return;
    if (!put.ok || !put.fileId) return patch({ error: put.status ? `${u.name} didn’t upload (HTTP ${put.status}).` : `${u.name} didn’t upload. Check your connection and retry.` });
    patch({ fileId: put.fileId, progress: 1, uploadedAt: Date.now() });
  } catch (e) {
    if (drafts.hasUpload(key, u.id)) patch({ error: integrationError(e) });
  } finally {
    running.delete(u.id);
  }
}

/** The upload chips in the draft under key (see drafts.ts for the keys). Typing in the draft doesn't redraw what uses them. */
export function useUploads(target: UploadTarget, source: IntegrationsSource | null, key: string): Uploads {
  loadOnce();
  const list = useSyncExternalStore((l) => drafts.subscribe(key, l), () => drafts.get(key).ups), loaded = copied !== null;
  useEffect(() => {
    if (source) for (const u of list) if (!u.fileId && !u.error && !running.has(u.id) && blobs.has(u.id)) void start(key, target, source, u);
  }, [key, source, list, loaded]);
  return {
    list,
    previews: Object.fromEntries(list.flatMap((u) => (previews.has(u.id) ? [[u.id, previews.get(u.id)!]] : []))),
    add: (files) => {
      const refused = (why: string) => toast(why, false, 'error');
      for (const picked of [...files]) {
        const room = uploadRoom(target, drafts.get(key).ups, { name: picked.name || 'This file', size: picked.size });
        if (room) {
          refused(room);
          break;
        }
        const id = newRequestId(), name = picked.name || pasteName(picked.type);
        drafts.set(key, 'ups', (l) => [...l, { id, name, type: mediaTypeOf({ name, type: picked.type }), bytes: picked.size, progress: 0 }]);
        void (async () => {
          let file: File;
          try {
            file = await readyFile(target, new File([picked], name, { type: picked.type }));
          } catch {
            file = picked;
          }
          if (!drafts.hasUpload(key, id)) return;
          const ok = uploadType(target, { name: file.name, type: file.type, size: file.size });
          if ('error' in ok) {
            drafts.set(key, 'ups', (l) => l.filter((u) => u.id !== id));
            return refused(ok.error);
          }
          const u: Upload = { id, name: file.name, type: ok.type, bytes: file.size, progress: 0 };
          blobs.set(id, new File([file], file.name, { type: ok.type }));
          setPreview(id, blobs.get(id)!, () => drafts.patchUpload(key, id, {}));
          drafts.patchUpload(key, id, u);
          if (source) void start(key, target, source, u);
        })();
      }
    },
    remove: (id) => {
      bridge.cancelPut(id);
      posts.get(id)?.abort();
      drafts.set(key, 'ups', (l) => l.filter((u) => u.id !== id));
      forget(id);
    },
    retry: (id) => {
      const u = list.find((x) => x.id === id);
      if (u && source) void start(key, target, source, u);
    },
    set: (v) => drafts.set(key, 'ups', v),
  };
}

/** A Slack or Asana attachment in a reply box, uploaded on send. */
export interface LocalFile { id: string; file: File; preview?: string }

const localFiles = (files: readonly DraftFile[]): LocalFile[] =>
  files.flatMap((f) => {
    const b = blobs.get(f.id);
    return b ? [{ id: f.id, file: b instanceof File ? b : new File([b], f.name, { type: f.type }), preview: f.type.startsWith('image/') ? previews.get(f.id) : undefined }] : [];
  });

/** The Slack or Asana attachments in the draft under key, with useState's shape. Removing one also needs forgetFile. */
export function useDraftFiles(key: string): [LocalFile[], Dispatch<SetStateAction<LocalFile[]>>] {
  loadOnce();
  return [
    localFiles(useDraft(drafts, key).files),
    (v) => {
      const next = typeof v === 'function' ? v(localFiles(drafts.get(key).files)) : v;
      for (const f of next) {
        blobs.set(f.id, f.file);
        if (f.preview) previews.set(f.id, f.preview);
      }
      drafts.set(key, 'files', next.map((f) => ({ id: f.id, name: f.file.name, type: f.file.type, bytes: f.file.size })));
    },
  ];
}

/** A file picked for a Slack or Asana reply, with its preview when it's an image. */
export const localFile = (file: File): LocalFile => {
  const f: LocalFile = { id: newRequestId(), file, preview: file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined };
  if (f.preview) previews.set(f.id, f.preview);
  return f;
};
export const forgetFile = forget;

/** A sent chip as its message keeps showing it on this Mac: the photo or video, or the file itself (kept so it still opens). */
export function sentLocal(u: Upload): LocalMedia | null {
  const preview = previews.get(u.id), blob = blobs.get(u.id);
  if (/^(image|video)\//.test(u.type)) return preview ? (kept.add(preview), { name: u.name, url: preview, video: u.type.startsWith('video/') }) : null;
  if (!blob) return null;
  const url = URL.createObjectURL(blob);
  kept.add(url);
  if (preview) kept.add(preview);
  return { name: u.name, url, video: false, file: { type: u.type, bytes: u.bytes, ...(preview ? { page: preview } : {}) } };
}

/** Opens a chip's file from this device's copy. */
async function openChip(u: Upload): Promise<void> {
  const blob = blobs.get(u.id);
  const failed = blob ? await openFile(u.name, blob) : t(onThis('agents.upload.gone', 'agents.upload.gonePc', 'agents.upload.goneComputer'));
  if (failed) toast(t('agents.list.openFailed', { name: u.name, error: failed }), false, 'error');
}

/**
 * The chips above a composer's text: a photo or video as a thumbnail that opens in the lightbox (paging through the
 * composer's photos and videos, like a sent message's); any other file as its PDF first page or kind, name, size and
 * type, which opens in the Mac's app for it. Each shows its upload progress, retry and remove. Enter and Space press
 * the focused chip's button here, before Kepler's own Enter (open the selection) and Space (peek) shortcuts can take them.
 */
export function UploadChips({ up, disabled }: { up: Uploads; disabled?: boolean }): ReactElement | null {
  const t = useT();
  const [shown, setShown] = useState<number | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  if (!up.list.length) return null;
  const errors = up.list.flatMap((u) => (u.error ? [u.error] : []));
  const viewable = up.list.filter((u) => /^(image|video)\//.test(u.type) && up.previews[u.id]);
  const close = () => {
    setShown(null);
    opener.current?.focus();
  };
  return (
    <>
      <div
        className="ibx-atts up-atts"
        onKeyDown={(e) => {
          if ((e.key !== 'Enter' && e.key !== ' ') || !(e.target instanceof HTMLButtonElement) || e.metaKey || e.ctrlKey || e.altKey) return;
          e.preventDefault();
          e.target.click();
        }}
      >
        {up.list.map((u) => {
          const src = up.previews[u.id], busy = !u.fileId && !u.error, pct = Math.round(u.progress * 100), media = /^(image|video)\//.test(u.type) && !!src;
          return (
            <span key={u.id} className={`ibx-att up-att ${media ? 'pic' : 'doc'} ${busy ? 'busy' : ''} ${u.error ? 'bad' : ''}`} title={u.error ?? (busy ? t('agents.upload.progressName', { name: u.name, percent: pct }) : u.name)}>
              {!media ? (
                <button type="button" className="up-open" title={t('agents.list.openFile', { name: u.name })} aria-label={t('agents.list.openFile', { name: u.name })} onClick={() => void openChip(u)}>
                  {src ? <img className="up-page" src={src} alt="" /> : <FileTile name={u.name} type={u.type} />}
                  <span className="up-text"><span className="lab">{u.name}</span><span className="up-meta">{busy && !blobs.has(u.id) ? t('agents.upload.converting') : `${fileLabel(u)} · ${fileSize(u.bytes)}`}</span></span>
                </button>
              ) : (
                <button
                  type="button"
                  className="up-view"
                  title={t('agents.list.viewFile', { name: u.name })}
                  aria-label={t('agents.list.viewFile', { name: u.name })}
                  onClick={(e) => {
                    opener.current = e.currentTarget;
                    setShown(viewable.indexOf(u));
                  }}
                >
                  {u.type.startsWith('video/') ? <video src={src} muted preload="metadata" /> : <img src={src} alt="" />}
                </button>
              )}
              {u.type.startsWith('video/') && src ? <span className="up-kind" aria-hidden="true">▶</span> : null}
              {busy ? <span className="up-bar" role="progressbar" aria-label={t('docs.uploading', { name: u.name })} aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} style={{ '--p': u.progress } as CSSProperties} /> : null}
              {u.error ? <button type="button" className="up-retry" aria-label={t('agents.upload.retryName', { name: u.name })} onClick={() => up.retry(u.id)}>↻</button> : null}
              <button type="button" aria-label={t('settings.removeName', { name: u.name })} disabled={disabled} onClick={() => up.remove(u.id)}>
                {I.x}
              </button>
            </span>
          );
        })}
      </div>
      {errors.length ? <div className="up-err" role="alert">{errors.join(' ')}</div> : null}
      {shown !== null && viewable[shown] ? <Lightbox images={viewable.map((u) => (u.type.startsWith('video/') ? { url: '', video: up.previews[u.id]! } : { url: up.previews[u.id]! }))} start={shown} onClose={close} /> : null}
    </>
  );
}

/** Whether a drag carries files, so a composer can take the drop. */
export const dragsFiles = (e: { dataTransfer: DataTransfer }): boolean => e.dataTransfer.types.includes('Files');
