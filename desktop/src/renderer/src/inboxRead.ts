// When an Inbox item counts as read on Mac. Showing it never does: arriving in Inbox, an archive moving the pane on, a
// filter change or a new item landing on top only puts a row on screen, so the row Inbox opens on stays unread. Picking a
// row does, at once: a click on it, J/K or the arrows onto it, Enter on it, or a link from elsewhere (a notification, Kepler
// Agent). A right-click only selects, so its menu can still mark the row read or leave it. Scrolling the row on screen
// by hand (wheel, trackpad or touch on its pane, past SCROLL_READ_PX) reads it too; a scroll Kepler makes itself doesn't.

interface Row { _id: string; read: boolean }

export interface InboxRead {
  /** You picked this row: it goes on screen and, when it's unread, is read now. */
  pick(row: Row): void;
  /** Puts this row on screen without reading it: the right-click before its menu. */
  select(row: Row): void;
}

export function inboxRead(show: (id: string) => void, markRead: (id: string) => void): InboxRead {
  return {
    pick(row) {
      show(row._id);
      if (!row.read) markRead(row._id);
    },
    select: (row) => show(row._id),
  };
}

/** The row J/K and the arrows land on from the one on screen (1 down, -1 up); from none, the first. */
export function stepRow<T extends { _id: string }>(rows: readonly T[], current: string | null, d: 1 | -1): T | null {
  const i = rows.findIndex((r) => r._id === current);
  return rows[Math.max(0, Math.min(rows.length - 1, (i < 0 ? -d : i) + d))] ?? null;
}

/** How far you scroll a pane by hand before its row counts as read: past a graze of the trackpad, under one wheel notch. */
export const SCROLL_READ_PX = 40;

/** Pixels per line and per page for a wheel event that reports lines or pages instead of pixels. */
const WHEEL_UNIT = [1, 16, 800];

export interface ScrollRead {
  /** A wheel or trackpad scroll over the pane; a pinch (ctrlKey) is zoom, not scroll. */
  wheel(e: { deltaY: number; deltaMode: number; ctrlKey: boolean }): void;
  /** A finger touches the pane, at clientY `y`. */
  touchStart(y: number): void;
  /** That finger moves to clientY `y`. */
  touchMove(y: number): void;
}

/**
 * Counts how far you scroll one pane by hand and calls `markRead` once, when it passes SCROLL_READ_PX. It only hears input
 * events, so scrollTo, scroll restoration, content loading and layout shifts, which fire scroll but no wheel or touch,
 * never count.
 */
export function scrollRead(markRead: () => void): ScrollRead {
  let moved = 0, done = false, touchY: number | null = null;
  const add = (px: number) => {
    if (done) return;
    moved += Math.abs(px);
    if (moved < SCROLL_READ_PX) return;
    done = true;
    markRead();
  };
  return {
    wheel: (e) => void (e.ctrlKey || add(e.deltaY * (WHEEL_UNIT[e.deltaMode] ?? 1))),
    touchStart: (y) => void (touchY = y),
    touchMove(y) {
      if (touchY !== null) add(y - touchY);
      touchY = y;
    },
  };
}
