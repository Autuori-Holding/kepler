// Unsent drafts, one per conversation (a Captain, an agent chat, a Slack thread or DM, an Asana task, a Kepler Agent
// chat): the text, the people picked in it, and its attachments. The store lives outside the composers, so switching
// screens or chats keeps a draft, and an upload that is still running finishes while you're elsewhere. It is written
// to disk (localStorage on the Mac, a file on the phone), so a draft also survives a relaunch.
//
// What's on disk is only what the chips need: names, types, sizes, the upload ids the backends granted, when they were
// granted, and on the phone the path of the local copy. Never a signed upload URL or a token. The local bytes themselves
// are kept by each app (IndexedDB on the Mac, the documents folder on the phone) within COPY_BUDGET.
// The Mac app, the phone app and their tests share this file.
import { useEffect, useSyncExternalStore, type SetStateAction } from 'react';
import { DRAFT_AGE } from './draftSync';
import type { Upload } from './uploads';

export { DRAFT_AGE };

export interface DraftMention { id: string; name: string }
/** A chip that uploads the moment it's attached (the agent, Capy). `uploadedAt` is when its id was granted; `uri` is its local copy on the phone. */
export interface DraftUpload extends Upload { uploadedAt?: number; uri?: string }
/** A Slack or Asana attachment, uploaded only on send. `uri` is its local copy on the phone. */
export interface DraftFile { id: string; name: string; type: string; bytes: number; uri?: string }
/** `textAt` is when the text last changed, here or (for a synced draft) on the device that typed it; `at` is any change. */
export interface ChatDraft { text: string; picked: DraftMention[]; ups: DraftUpload[]; files: DraftFile[]; at: number; textAt?: number }

export const EMPTY_DRAFT: ChatDraft = Object.freeze({ text: '', picked: [], ups: [], files: [], at: 0 }) as ChatDraft;

/** Where the drafts are kept: one localStorage key on the Mac, one file's name on the phone. */
export const DRAFTS_KEY = 'kepler.drafts';
/** The most conversations with a draft; the oldest go first. */
export const DRAFT_LIMIT = 40;
/** An upload id older than this is dropped, as the New chat sheet does: an agent grant lasts a day. */
export const UPLOAD_TTL = 23 * 3_600_000;
/** The most bytes of attachments each app keeps on disk for drafts, newer drafts first. Anything over it lives in memory only. */
export const COPY_BUDGET = 256 * 1024 * 1024;

/** A Captain's draft. Same key the Mac used for the text alone, so those drafts carry over. */
export const captainDraftKey = (id: string): string => `kepler.draft.capy:${id}`;
/** A Kepler Agent chat's draft; null is a new chat. */
export const agentDraftKey = (chatId: string | null): string => `kepler.agent.${chatId ?? 'new'}`;
/** A plain chat's draft (its attachments); null is a new chat. */
export const plainDraftKey = (chatId: string | null): string => `kepler.plain.${chatId ?? 'new'}`;

export const draftEmpty = (d: ChatDraft): boolean => !d.text.trim() && !d.ups.length && !d.files.length;

const str = (v: unknown): v is string => typeof v === 'string';
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** One draft as written to disk: no progress or errors, and mentions only while their name is still in the text. */
function stored(d: ChatDraft): ChatDraft {
  return {
    text: d.text,
    picked: d.picked.filter((p) => d.text.includes(`@${p.name}`)).map((p) => ({ id: p.id, name: p.name })),
    ups: d.ups.map((u) => ({ id: u.id, name: u.name, type: u.type, bytes: u.bytes, progress: u.fileId ? 1 : 0, ...(u.fileId ? { fileId: u.fileId, uploadedAt: u.uploadedAt ?? d.at } : {}), ...(u.uri ? { uri: u.uri } : {}) })),
    files: d.files.map((f) => ({ id: f.id, name: f.name, type: f.type, bytes: f.bytes, ...(f.uri ? { uri: f.uri } : {}) })),
    at: d.at,
    ...(d.textAt ? { textAt: d.textAt } : {}),
  };
}

type Loose = Record<string, unknown>;
/** One draft read back from disk, or null when nothing in it is still usable. */
function readOne(v: unknown, now: number): ChatDraft | null {
  if (!v || typeof v !== 'object') return null;
  const d = v as Loose;
  if (!num(d.at) || now - d.at > DRAFT_AGE) return null;
  const list = (x: unknown): Loose[] => (Array.isArray(x) ? x.filter((i): i is Loose => !!i && typeof i === 'object') : []);
  const ups = list(d.ups).flatMap((u): DraftUpload[] => {
    if (!str(u.id) || !str(u.name) || !str(u.type) || !num(u.bytes)) return [];
    if (u.fileId !== undefined && (!str(u.fileId) || !num(u.uploadedAt) || now - u.uploadedAt > UPLOAD_TTL)) return [];
    return [{ id: u.id, name: u.name, type: u.type, bytes: u.bytes, progress: str(u.fileId) ? 1 : 0, ...(str(u.fileId) && num(u.uploadedAt) ? { fileId: u.fileId, uploadedAt: u.uploadedAt } : {}), ...(str(u.uri) ? { uri: u.uri } : {}) }];
  });
  const files = list(d.files).flatMap((f): DraftFile[] => (str(f.id) && str(f.name) && str(f.type) && num(f.bytes) ? [{ id: f.id, name: f.name, type: f.type, bytes: f.bytes, ...(str(f.uri) ? { uri: f.uri } : {}) }] : []));
  const picked = list(d.picked).flatMap((p): DraftMention[] => (str(p.id) && str(p.name) ? [{ id: p.id, name: p.name }] : []));
  const draft: ChatDraft = { text: str(d.text) ? d.text : '', picked, ups, files, at: d.at, ...(num(d.textAt) ? { textAt: d.textAt } : {}) };
  return draftEmpty(draft) ? null : draft;
}

/** Drafts kept on disk: the newest DRAFT_LIMIT with something in them. Keys starting with ~ stay in memory. */
function kept(all: Record<string, ChatDraft>): [string, ChatDraft][] {
  return Object.entries(all)
    .filter(([k, d]) => !k.startsWith('~') && !draftEmpty(d))
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, DRAFT_LIMIT);
}

export function parseDrafts(raw: string | null | undefined, now: number): Record<string, ChatDraft> {
  try {
    const all = (JSON.parse(raw ?? '') as { drafts?: Record<string, unknown> }).drafts ?? {};
    const out: Record<string, ChatDraft> = {};
    for (const [k, v] of Object.entries(all)) {
      const d = readOne(v, now);
      if (d) out[k] = d;
    }
    return Object.fromEntries(kept(out));
  } catch {
    return {};
  }
}

export const serializeDrafts = (all: Record<string, ChatDraft>): string => JSON.stringify({ v: 1, drafts: Object.fromEntries(kept(all).map(([k, d]) => [k, stored(d)])) });

/**
 * Attachments whose local copies are kept on disk, by id: the chips in kept drafts, newest draft first, until the
 * budget. A file over it still survives switching chats, in memory, but not a relaunch.
 */
export function copiesToKeep(all: Record<string, ChatDraft>, budget = COPY_BUDGET): Set<string> {
  const keep = new Set<string>();
  let left = budget;
  for (const [, d] of kept(all))
    for (const f of [...d.ups, ...d.files]) {
      if (f.bytes > left) continue;
      left -= f.bytes;
      keep.add(f.id);
    }
  return keep;
}

/** Every attachment id in any draft, kept on disk or not. */
export const draftFileIds = (all: Record<string, ChatDraft>): Set<string> => new Set(Object.values(all).flatMap((d) => [...d.ups, ...d.files].map((f) => f.id)));

/** How a store reads and writes its drafts. legacy hands over, once, the text an older build kept under the same key. */
export interface DraftDisk {
  read(): string | null;
  write(raw: string): void;
  legacy?(key: string): Pick<ChatDraft, 'text' | 'picked'> | null;
}

export class Drafts {
  private all: Record<string, ChatDraft>;
  private readonly checked = new Set<string>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly watchers = new Set<() => void>();
  private readonly typers = new Set<(key: string) => void>();
  /** Text the other device last put in each draft (receive), until it's changed here. */
  private readonly landed = new Map<string, string>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;

  constructor(
    private disk: DraftDisk,
    private readonly now: () => number = Date.now,
    private readonly delay = 300,
  ) {
    this.all = this.read();
  }

  private read(): Record<string, ChatDraft> {
    let raw: string | null = null;
    try {
      raw = this.disk.read();
    } catch {}
    return parseDrafts(raw, this.now());
  }

  /**
   * Moves to another store, the phone's next account: what's waiting is written to the store it belongs to first,
   * then every draft held here is dropped and read again from `disk`, so nothing from one account shows in another.
   */
  reopen(disk: DraftDisk): void {
    this.flush();
    this.disk = disk;
    this.all = this.read();
    this.checked.clear();
    this.landed.clear();
    for (const set of this.listeners.values()) for (const l of set) l();
    for (const w of this.watchers) w();
  }

  get(key: string): ChatDraft {
    const d = this.all[key];
    if (d || this.checked.has(key)) return d ?? EMPTY_DRAFT;
    this.checked.add(key);
    const old = this.disk.legacy?.(key);
    if (!old?.text.trim()) return EMPTY_DRAFT;
    const moved: ChatDraft = { ...EMPTY_DRAFT, text: old.text, picked: old.picked, at: this.now() };
    this.all[key] = moved;
    this.save();
    return moved;
  }

  /**
   * Changes one conversation's draft. An empty draft is deleted, so clearing it (on send or remove) leaves nothing behind.
   * `remoteAt` marks text that came from the other device, typed then; text changed here tells onType.
   */
  update(key: string, change: (d: ChatDraft) => ChatDraft, remoteAt?: number): void {
    const cur = this.get(key), next = change(cur);
    if (next === cur) return;
    const typed = next.text !== cur.text, at = this.now();
    if (draftEmpty(next)) delete this.all[key];
    else this.all[key] = { ...next, at, textAt: typed ? (remoteAt ?? at) : cur.textAt };
    if (typed && remoteAt !== undefined) this.landed.set(key, next.text);
    else if (typed) this.landed.delete(key);
    this.emit(key);
    if (typed && remoteAt === undefined) for (const l of this.typers) l(key);
    this.save();
  }

  /** Puts the other device's text into a draft, dated when it was typed there; this device's attachments stay. */
  receive(key: string, text: string, at: number): void {
    this.update(key, (d) => (d.text === text ? d : { ...d, text }), at);
  }

  /** The text the other device last put in this draft, while nothing has changed it here since; composers keep the caret in place for it. */
  arrived(key: string): string | undefined {
    return this.landed.get(key);
  }

  /** Called with the key whenever a draft's text changes here (typing, clearing, sending), not when it arrives from the other device. */
  onType(listener: (key: string) => void): () => void {
    this.typers.add(listener);
    return () => void this.typers.delete(listener);
  }

  clear(key: string): void {
    this.update(key, () => EMPTY_DRAFT);
  }

  /** Sets one field of a draft, with React's setState shape. */
  set<K extends 'text' | 'picked' | 'ups' | 'files'>(key: string, field: K, value: SetStateAction<ChatDraft[K]>): void {
    this.update(key, (d) => {
      const v = typeof value === 'function' ? (value as (cur: ChatDraft[K]) => ChatDraft[K])(d[field]) : value;
      return v === d[field] ? d : { ...d, [field]: v };
    });
  }

  /** Changes one upload chip; a chip that's gone (removed, or sent) is left alone. */
  patchUpload(key: string, id: string, patch: Partial<DraftUpload>): void {
    this.update(key, (d) => (d.ups.some((u) => u.id === id) ? { ...d, ups: d.ups.map((u) => (u.id === id ? { ...u, ...patch } : u)) } : d));
  }

  hasUpload(key: string, id: string): boolean {
    return this.get(key).ups.some((u) => u.id === id);
  }

  snapshot(): Record<string, ChatDraft> {
    return this.all;
  }

  subscribe(key: string, listener: () => void): () => void {
    let set = this.listeners.get(key);
    if (!set) this.listeners.set(key, (set = new Set()));
    set.add(listener);
    return () => void set.delete(listener);
  }

  /** Called after any draft changes, and on refresh(). */
  watch(listener: () => void): () => void {
    this.watchers.add(listener);
    return () => void this.watchers.delete(listener);
  }

  /** Redraws every composer, for when something outside the drafts changed (local copies loaded after a relaunch). */
  refresh(): void {
    for (const k of Object.keys(this.all)) this.all[k] = { ...this.all[k]! };
    for (const set of this.listeners.values()) for (const l of set) l();
    for (const w of this.watchers) w();
  }

  /**
   * Writes now instead of after the short delay, for when the app is closing or going to the background. A store with
   * nothing new writes nothing, so a Mac window without composers (tray, Quick add) never overwrites the main one's.
   */
  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.dirty) return;
    this.dirty = false;
    try {
      this.disk.write(serializeDrafts(this.all));
    } catch {}
  }

  private emit(key: string): void {
    for (const l of this.listeners.get(key) ?? []) l();
    for (const w of this.watchers) w();
  }

  private save(): void {
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), this.delay);
  }
}

/** One conversation's draft, redrawn whenever it changes. */
export const useDraft = (store: Drafts, key: string): ChatDraft => useSyncExternalStore((l) => store.subscribe(key, l), () => store.get(key));

/** A composer box's focus handlers for draftSync's focus guard; a composer that goes away counts as unfocused. */
export function useDraftFocus(sync: { focus(key: string, on: boolean): void }, key: string): { onFocus: () => void; onBlur: () => void } {
  useEffect(() => () => sync.focus(key, false), [sync, key]);
  return { onFocus: () => sync.focus(key, true), onBlur: () => sync.focus(key, false) };
}
