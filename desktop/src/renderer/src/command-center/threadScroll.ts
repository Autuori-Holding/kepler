// Following a streaming answer, the way a chat does: the thread sticks to the bottom while the owner is
// at the bottom, lets go the moment they scroll up to read, and offers a way back down.

/** How far from the bottom still counts as "at the bottom", so a small wobble does not unpin. */
export const PIN_SLACK_PX = 80;

export interface ScrollBox {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
}

export function isPinned(box: ScrollBox, slack: number = PIN_SLACK_PX): boolean {
  return box.scrollHeight - box.scrollTop - box.clientHeight <= slack;
}

/** Moves the box to its end when it was pinned. Returns whether it moved. */
export function followBottom(box: ScrollBox & { scrollTop: number }, pinned: boolean): boolean {
  if (!pinned) return false;
  box.scrollTop = box.scrollHeight;
  return true;
}
