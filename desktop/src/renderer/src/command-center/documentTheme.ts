// The menus and popovers are mounted on document.body, outside `.cc-root`, so the tokens that the
// theme sets on `.cc-root` never reach them and they fall back to the default dark colours. The same
// two attributes go on <html> as well, which every portal inherits from.
import { useEffect } from 'react';

export function applyDocumentTheme(root: HTMLElement, themeId: string, mode: string): void {
  root.dataset.ccTheme = themeId;
  root.dataset.ccMode = mode;
  root.style.colorScheme = mode;
}

export function useDocumentTheme(themeId: string, mode: string): void {
  useEffect(() => applyDocumentTheme(document.documentElement, themeId, mode), [themeId, mode]);
}
