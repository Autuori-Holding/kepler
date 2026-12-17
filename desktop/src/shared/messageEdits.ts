import type { InboxComment, ThreadMessage } from './integrations';

/** Whether a Slack message can be edited or deleted from kepler: the backend marks yours when the token allows it. */
export const canChangeMessage = (m: Pick<ThreadMessage, 'editable'>): boolean => !!m.editable;

/** Whether an Asana comment on the item is yours (and known by its story, so it can be changed). */
export const canChangeComment = (c: Pick<InboxComment, 'gid' | 'mine'>): boolean => !!(c.mine && c.gid);

/** A thread with one message's text replaced and marked edited, or the message removed (`text` null). */
export function threadWith(thread: readonly ThreadMessage[], ts: string, text: string | null): ThreadMessage[] {
  if (text === null) return thread.filter((m) => m.ts !== ts);
  return thread.map((m) => (m.ts === ts ? { ...m, text, md: undefined, edited: true } : m));
}

/** Puts one message back as it was in `before`, in its place by time, leaving any newer changes to the rest alone. */
export function restoreMessage(thread: readonly ThreadMessage[], before: readonly ThreadMessage[], ts: string): ThreadMessage[] {
  const old = before.find((m) => m.ts === ts);
  if (!old) return [...thread];
  if (thread.some((m) => m.ts === ts)) return thread.map((m) => (m.ts === ts ? old : m));
  return [...thread, old].sort((a, b) => Number(a.ts) - Number(b.ts));
}

/** Comment changes waiting on Asana, by story gid: the new text, or null while it's being deleted. */
export type PendingComments = Readonly<Record<string, string | null>>;

/** The item's comments with pending changes shown. */
export function commentsWith(comments: readonly InboxComment[], pending: PendingComments): InboxComment[] {
  return comments.flatMap((c) => {
    if (!c.gid || !(c.gid in pending)) return [c];
    const text = pending[c.gid];
    return text === null ? [] : [{ ...c, text: text!, edited: true }];
  });
}

/** Drops the pending changes the item's comments now show: a deleted comment gone, an edit Asana has recorded. */
export function settledComments(pending: PendingComments, comments: readonly InboxComment[]): PendingComments {
  const done = (gid: string, text: string | null) => {
    const c = comments.find((x) => x.gid === gid);
    return text === null ? !c : !!c && (c.text === text || !!c.edited);
  };
  const left = Object.entries(pending).filter(([gid, text]) => !done(gid, text));
  return left.length === Object.keys(pending).length ? pending : Object.fromEntries(left);
}

/**
 * An optimistic change: `apply` shows it at once, then `call` asks the provider. A result replaces the state (the
 * provider's own version); null keeps the change. On failure `undo` takes it back and `fail` reports why.
 * Resolves whether the change stuck.
 */
export async function optimistic<T>(update: (f: (cur: T) => T) => void, apply: (cur: T) => T, undo: (cur: T) => T, call: () => Promise<T | null>, fail: (e: unknown) => void): Promise<boolean> {
  update(apply);
  try {
    const r = await call();
    if (r !== null) update(() => r);
    return true;
  } catch (e) {
    update(undo);
    fail(e);
    return false;
  }
}
