import type { CSSProperties } from 'react';
// Where the conversation menu goes: under its button when there is room, above it otherwise.
// The list scrolls (overflow-y: auto), so an absolutely positioned menu would be clipped and float
// away; a fixed position measured from the button stays attached to it.
export interface MenuAnchor {
  top: number;
  left: number;
  minWidth: number;
  placement: 'below' | 'above';
}

const MENU_MIN_WIDTH = 150;
const MENU_HEIGHT_ESTIMATE = 220;
const GAP = 6;

export function conversationMenuAnchor(button: HTMLElement): MenuAnchor {
  const rect = button.getBoundingClientRect();
  const roomBelow = window.innerHeight - rect.bottom;
  const placement: 'below' | 'above' = roomBelow < MENU_HEIGHT_ESTIMATE && rect.top > roomBelow ? 'above' : 'below';
  const top = placement === 'below' ? rect.bottom + GAP : Math.max(GAP, rect.top - MENU_HEIGHT_ESTIMATE - GAP);
  const left = Math.max(GAP, Math.min(rect.right - MENU_MIN_WIDTH, window.innerWidth - MENU_MIN_WIDTH - GAP));
  return { top, left, minWidth: MENU_MIN_WIDTH, placement };
}

/**
 * Inline style of a menu pinned to its button. `.kp-conv-popover` anchors itself with `right: 4px`; a fixed
 * menu that also gets `left` would stretch across the window, so the right edge is released here.
 */
export function fixedMenuStyle(anchor: MenuAnchor | null, minWidth = anchor?.minWidth): CSSProperties | undefined {
  if (!anchor) return undefined;
  return { position: 'fixed', top: anchor.top, left: anchor.left, right: 'auto', minWidth };
}
