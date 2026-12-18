import { useEffect, useRef, type RefObject } from 'react';

// Focus handling for the overlays that are plain `<div role="dialog" aria-modal="true">`.
//
// `aria-modal` is only a promise: nothing stops Tab from walking into the page behind. A native
// `<dialog>` opened with showModal() does it all, and `SideSheet` and `ConfirmDialog` use one. These
// overlays keep their own backdrop layout, so they follow the "custom overlay" rules of the Chrome
// Modern Web Guidance accessibility guide (WCAG 2.4.3, 1.3.2): outside content is `inert`, focus
// moves into the overlay, and focus returns to the control that opened it.

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

// Live regions (the toast) must still be announced while a dialog is open.
const KEEP_LIVE = '[aria-live], [role="status"], [role="alert"]';

/** Make everything outside `dialog` inert. Returns the undo. */
export function inertOutside(dialog: HTMLElement): () => void {
  const marked: HTMLElement[] = [];
  let node: HTMLElement = dialog;
  while (node.parentElement && node !== document.body) {
    const parent: HTMLElement = node.parentElement;
    for (const sibling of Array.from(parent.children)) {
      if (!(sibling instanceof HTMLElement) || sibling === node || sibling.hasAttribute('inert')) continue;
      if (sibling.matches('script, style, link')) continue;
      if (sibling.matches(KEEP_LIVE)) continue;
      // A modal dialog stacked above this one stays usable.
      if (sibling.querySelector('[role="dialog"][aria-modal="true"]') || sibling.matches('[role="dialog"]')) continue;
      sibling.setAttribute('inert', '');
      marked.push(sibling);
    }
    node = parent;
  }
  return () => {
    for (const element of marked) element.removeAttribute('inert');
  };
}

/** Where focus goes first: an `autofocus` field, else the first control, else the dialog itself. */
export function initialFocusTarget(dialog: HTMLElement): HTMLElement {
  const wanted = dialog.querySelector<HTMLElement>('[autofocus], [data-autofocus]');
  if (wanted) return wanted;
  return dialog.querySelector<HTMLElement>(FOCUSABLE) ?? dialog;
}

/**
 * Attach the returned ref to the element that has `role="dialog"`. While `active` is true the page
 * behind is inert, focus is inside the dialog, and closing it puts focus back where it was.
 */
export function useModalFocus<T extends HTMLElement>(active = true): RefObject<T | null> {
  const ref = useRef<T | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const wasActive = useRef(false);

  // Read during render, before React's own `autoFocus` moves focus into the dialog.
  if (active && !wasActive.current && typeof document !== 'undefined') {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }
  wasActive.current = active;

  useEffect(() => {
    const dialog = ref.current;
    if (!active || !dialog) return;
    const release = inertOutside(dialog);
    if (!dialog.contains(document.activeElement)) {
      const target = initialFocusTarget(dialog);
      if (target === dialog && dialog.tabIndex < 0) dialog.tabIndex = -1;
      target.focus({ preventScroll: true });
    }
    const back = opener.current;
    return () => {
      release();
      if (back && back.isConnected && back !== document.body) back.focus({ preventScroll: true });
    };
  }, [active]);

  return ref;
}
