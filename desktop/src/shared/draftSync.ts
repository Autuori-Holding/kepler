// Draft text that follows you between the Mac and phone apps, for Captains, crew threads and agent chats (syncedDraft).
// Each app keeps its drafts in its own store (drafts.ts); this keeps the text of the synced ones in step with the
// Convex `drafts` table, which both apps watch live:
//
// - Typing writes the text DRAFT_DEBOUNCE after you stop. Clearing the box, or sending, writes an empty draft at once,
//   which clears it on the other device too.
// - Edits merge, they never overwrite (textMerge.ts). Each device keeps the last text it shares with the table (its
//   base, kept on disk) and writes its text with that base; drafts:edit merges it into whatever the table holds now, in
//   one transaction. Text that arrives from the other device is merged into this one's the same way, so text typed on
//   both at once, or offline on one, ends up in both, and the devices settle on the same text.
// - Text from the other device lands only while that conversation's box isn't focused here, or once you've stopped
//   typing in it for DRAFT_IDLE, so it never changes under your cursor. It never moves focus or the selected chat.
// - Attachments and @mentions stay on the device. Slack, DM and Asana drafts never leave it at all.
// - A draft this device kept before syncing existed goes up the first time the table is read, merged with what's there.
import type { DraftDisk, Drafts } from './drafts';
import { mergeText } from './textMerge';
import { CANVAS } from './canvasAgent';

/** One synced draft as the Convex `drafts` table holds it; empty text is a cleared draft. */
export type DraftRow = { conv: string; text: string; updatedAt: number; device: string };
/** A write from this device: its text and the table's text it started from, which drafts:edit merges against. */
export type DraftEdit = DraftRow & { base: string };

/**
 * Drafts whose text is kept in step between the Mac and phone apps through Convex: Captains and crew threads
 * (Capy threads, captainDraftKey) and agent chats (agents.ts draftKey with an agent chat). Nothing else matches: a Slack
 * thread or DM, an Asana task, Kepler Agent and an edit box keep their drafts on the device. DM text is never stored
 * (a product rule), so the Convex mutation checks this too and refuses any other key.
 */
export const syncedDraft = (key: string): boolean => key.length <= 240 && new RegExp(`^kepler\\.draft\\.(capy:[\\w-]+|${CANVAS}_[\\w.-]+)$`).test(key);

/** A draft nobody touched for this long is dropped, here (drafts.ts) and in Convex. */
export const DRAFT_AGE = 30 * 24 * 3_600_000;
export const DRAFT_DEBOUNCE = 600;
export const DRAFT_IDLE = 3_000;
/** The longest draft text that syncs; a longer one stays on the device. */
export const DRAFT_TEXT_MAX = 20_000;

/** A draft's text as it's synced: blank text is no text. */
export const syncText = (text: string): string => (text.trim() ? text : '');

/** Where each device keeps its bases, beside its drafts. */
export const DRAFT_BASES_KEY = 'kepler.draftBases';

/**
 * What this device knows of one synced draft: the table's latest text (`server`, written at `at`), and `base`, the
 * table's text this device's draft last took in. Both its draft and `server` grew from `base`, so a three-way merge
 * of the two against it keeps what each side typed. No base: the device hasn't shared this draft yet.
 */
interface Known { server: string; at: number; base?: string }

export class DraftSync {
  private edit: ((edit: DraftEdit) => Promise<DraftRow>) | null = null;
  /** Whether the table has been read: until then nothing is written, so this device merges against what's there. */
  private ready = false;
  private readonly known = new Map<string, Known>();
  /** Writes waiting for typing to pause. */
  private readonly writes = new Map<string, ReturnType<typeof setTimeout>>();
  /** Text written and not yet answered, per conversation: one write at a time, so each starts from a known base. */
  private readonly sending = new Map<string, string>();
  /** The newest row read while a write was out, taken in once it's answered. */
  private readonly later = new Map<string, DraftRow>();
  /** Conversations to bring in step once connected and read. */
  private readonly queued = new Set<string>();
  /** Text from the other device held back while you type here. */
  private readonly held = new Map<string, ReturnType<typeof setTimeout>>();
  /** Composers focused now, and since when. */
  private readonly focused = new Map<string, number>();
  /** When you last typed in each conversation here. */
  private readonly typed = new Map<string, number>();
  /** When you cleared a draft here, for a cleared draft the store no longer holds. */
  private readonly cleared = new Map<string, number>();

  constructor(
    private readonly store: Drafts,
    readonly device: string,
    private disk: DraftDisk | null = null,
    private readonly now: () => number = Date.now,
    private readonly debounce = DRAFT_DEBOUNCE,
    private readonly idle = DRAFT_IDLE,
  ) {
    store.onType((key) => this.local(key));
    this.load();
  }

  /** Starts writing through `edit` (drafts:edit). Returns the disconnect. */
  connect(edit: (edit: DraftEdit) => Promise<DraftRow>): () => void {
    this.edit = edit;
    this.sending.clear();
    if (this.ready) this.catchUp();
    return () => {
      if (this.edit === edit) this.edit = null;
    };
  }

  /**
   * Moves to another account's bases (the phone's switcher), after its store reopened on that account's drafts. Writes
   * waiting for a pause go to the account they were typed in first; then everything this knew about the last account's
   * table is dropped, the connection with it, and nothing is written until the next table has been read, so catchUp
   * only ever sees the open account's drafts.
   */
  reopen(disk: DraftDisk | null): void {
    this.flush();
    for (const t of this.held.values()) clearTimeout(t);
    for (const map of [this.known, this.writes, this.sending, this.later, this.held, this.focused, this.typed, this.cleared]) map.clear();
    this.queued.clear();
    this.ready = false;
    this.edit = null;
    this.disk = disk;
    this.load();
  }

  /** Every row of the Convex `drafts` table, each time it changes. */
  receive(rows: readonly DraftRow[]): void {
    this.ready = true;
    for (const row of rows) {
      if (!syncedDraft(row.conv)) continue;
      if (this.sending.has(row.conv)) {
        const l = this.later.get(row.conv);
        if (!l || row.updatedAt > l.updatedAt) this.later.set(row.conv, row);
        continue;
      }
      const k = this.known.get(row.conv);
      if (k && row.updatedAt <= k.at) continue;
      this.known.set(row.conv, { ...k, server: row.text, at: row.updatedAt });
      this.save();
      this.settle(row.conv);
    }
    this.catchUp();
  }

  /** A synced conversation's composer gained or lost focus. Leaving it lets held text from the other device in. */
  focus(key: string, on: boolean): void {
    if (on) return void this.focused.set(key, this.now());
    this.focused.delete(key);
    const t = this.held.get(key);
    if (!t) return;
    clearTimeout(t);
    this.held.delete(key);
    this.settle(key);
  }

  /** Writes every draft still waiting for a pause now, for when the app is closing or going to the background. */
  flush(): void {
    for (const [key, t] of this.writes) {
      clearTimeout(t);
      this.writes.delete(key);
      this.write(key);
    }
  }

  /** Drafts kept here before syncing, and anything changed while disconnected: each is merged with the table's. */
  private catchUp(): void {
    if (!this.edit) return;
    const keys = new Set([...this.queued, ...Object.keys(this.store.snapshot()).filter(syncedDraft)]);
    this.queued.clear();
    for (const key of keys) this.settle(key);
  }

  /** You changed a draft's text here: it's written once you pause, or at once when the box is now empty. */
  private local(key: string): void {
    if (!syncedDraft(key)) return;
    const at = this.now(), empty = !syncText(this.store.get(key).text);
    this.typed.set(key, at);
    if (empty) this.cleared.set(key, at);
    else this.cleared.delete(key);
    const t = this.writes.get(key);
    if (t) clearTimeout(t);
    this.writes.set(key, setTimeout(() => (this.writes.delete(key), this.write(key)), empty ? 0 : this.debounce));
  }

  /** When this device's text for a conversation was typed (or cleared); 0 when it has none. */
  private localAt(key: string): number {
    const d = this.store.get(key);
    return d.textAt ?? this.cleared.get(key) ?? d.at;
  }

  /** Sends this device's text with its base; drafts:edit answers with the table's text, which holds it. */
  private write(key: string): void {
    if (!this.edit || !this.ready) return void this.queued.add(key);
    if (this.sending.has(key)) return;
    const text = syncText(this.store.get(key).text), k = this.known.get(key);
    if (text.length > DRAFT_TEXT_MAX) return;
    if (k ? text === k.server : !text) return this.based(key, text);
    const base = k?.base ?? '';
    this.sending.set(key, text);
    this.edit({ conv: key, text, base, updatedAt: this.localAt(key) || this.now(), device: this.device }).then(
      (row) => this.answered(key, text, row),
      () => {
        if (this.sending.get(key) !== text) return;
        this.sending.delete(key);
        this.queued.add(key);
        const later = this.later.get(key), k = this.known.get(key);
        this.later.delete(key);
        if (later && (!k || later.updatedAt > k.at)) this.known.set(key, { ...k, server: later.text, at: later.updatedAt });
      },
    );
  }

  /** A write was answered: the table's text grew from what was sent, so that's the base until this device takes it in. */
  private answered(key: string, sent: string, row: DraftRow): void {
    if (this.sending.get(key) !== sent) return;
    this.sending.delete(key);
    const later = this.later.get(key);
    this.later.delete(key);
    const newest = later && later.updatedAt > row.updatedAt ? later : row;
    this.known.set(key, { server: newest.text, at: newest.updatedAt, base: sent });
    this.save();
    this.settle(key);
  }

  /** Brings one conversation in step: this device's edits go up, and the table's are merged in after the focus guard. */
  private settle(key: string): void {
    if (this.writes.has(key) || this.sending.has(key)) return;
    const k = this.known.get(key), text = syncText(this.store.get(key).text);
    if (!k) {
      if (text) this.write(key);
      return;
    }
    if (k.server === text) return this.based(key, text);
    if (k.base === k.server) return this.write(key);
    const wait = this.waitFor(key);
    if (wait > 0) {
      if (!this.held.has(key)) this.held.set(key, setTimeout(() => (this.held.delete(key), this.settle(key)), wait));
      return;
    }
    const merged = k.base !== undefined ? mergeText(k.base, text, k.server) : !text || (!k.server && k.at > this.localAt(key)) ? k.server : mergeText('', text, k.server);
    this.based(key, k.server);
    if (merged !== text) this.store.receive(key, merged, k.at);
    if (merged !== k.server) this.write(key);
  }

  /** The draft here now holds the table's `text`. */
  private based(key: string, text: string): void {
    const k = this.known.get(key);
    if (!k || k.base === text) return;
    k.base = text;
    this.save();
  }

  /** How long text from the other device waits: until you leave this box, or haven't typed in it for DRAFT_IDLE. */
  private waitFor(key: string): number {
    const since = this.focused.get(key);
    if (since === undefined) return 0;
    return Math.max(0, Math.max(since, this.typed.get(key) ?? 0) + this.idle - this.now());
  }

  /** The bases kept on disk, so a relaunch (or a kill mid-edit) still merges instead of guessing. */
  private load(): void {
    try {
      const all = (JSON.parse(this.disk?.read() ?? '') as { known?: Record<string, Known> }).known ?? {};
      const oldest = this.now() - DRAFT_AGE;
      for (const [key, k] of Object.entries(all))
        if (syncedDraft(key) && typeof k?.server === 'string' && typeof k.at === 'number' && k.at > oldest && (k.base === undefined || typeof k.base === 'string')) this.known.set(key, k);
    } catch {}
  }

  private save(): void {
    if (!this.disk) return;
    try {
      this.disk.write(JSON.stringify({ v: 1, known: Object.fromEntries(this.known) }));
    } catch {}
  }
}
