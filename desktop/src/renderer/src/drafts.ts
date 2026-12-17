// The Mac's drafts (shared/drafts.ts), kept in localStorage. The attachments' bytes are kept by uploads.tsx. The text of
// Captain, crew thread and agent chat drafts also syncs with the phone (shared/draftSync.ts), from the main window only.
import { useLayoutEffect, useRef, type RefObject } from 'react';
import { readDraft } from '../../shared/agents';
import { Drafts, DRAFTS_KEY } from '../../shared/drafts';
import { DRAFT_BASES_KEY, DraftSync } from '../../shared/draftSync';
import { newRequestId } from '../../shared/newChat';
import { mapCaret } from '../../shared/textMerge';

export const drafts = new Drafts({
  read: () => localStorage.getItem(DRAFTS_KEY),
  write: (raw) => localStorage.setItem(DRAFTS_KEY, raw),
  legacy: (key) => {
    const raw = localStorage.getItem(key);
    if (raw === null) return null;
    localStorage.removeItem(key);
    return raw.startsWith('{') ? readDraft(raw) : { text: raw, picked: [] };
  },
});

/** This Mac, as the synced drafts it writes name it. */
function device(): string {
  const id = `mac-${newRequestId().slice('kepler-'.length)}`;
  try {
    const saved = localStorage.getItem('kepler.device');
    if (saved) return saved;
    localStorage.setItem('kepler.device', id);
  } catch {}
  return id;
}

export const draftSync = new DraftSync(drafts, device(), { read: () => localStorage.getItem(DRAFT_BASES_KEY), write: (raw) => localStorage.setItem(DRAFT_BASES_KEY, raw) });

/**
 * Keeps the caret on the same words when the other device's text lands in this box while it's focused: setting a
 * textarea's value puts the caret at the end, so it goes back where it was, moved through the change.
 */
export function useKeepCaret(box: RefObject<HTMLTextAreaElement | null>, key: string, text: string): void {
  const was = useRef<{ value: string; start: number; end: number } | null>(null);
  const el = box.current;
  if (el && el.value !== text && el === document.activeElement && drafts.arrived(key) === text) was.current = { value: el.value, start: el.selectionStart, end: el.selectionEnd };
  useLayoutEffect(() => {
    const w = was.current, el = box.current;
    was.current = null;
    if (w && el?.value === text) el.setSelectionRange(mapCaret(w.value, text, w.start), mapCaret(w.value, text, w.end));
  }, [text]);
}

globalThis.addEventListener?.('pagehide', () => {
  drafts.flush();
  draftSync.flush();
});
