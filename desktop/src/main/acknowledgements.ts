// Kepler › Acknowledgements: the licence texts the app ships, in a window of their own. electron-builder.cjs copies every
// file below into Contents/Resources/licenses/, and release.yml's Verify step fails when one is missing from the app.
import { app, BrowserWindow, nativeTheme } from 'electron';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { WINDOW_BG } from '../shared/theme';
import { t } from '../shared/i18n';

/** What the window lists, in order: a title and the file's path in Kepler/. The app ships each one under its base name. */
export const LICENSE_FILES = [
  { title: 'Kepler (Apache License 2.0)', from: 'LICENSE' },
  { title: 'Kepler notice', from: 'NOTICE' },
  { title: 'Third-party notices', from: 'THIRD_PARTY_NOTICES.md' },
  { title: 'Third-party licences', from: 'licenses/THIRD_PARTY_LICENSES.txt' },
  { title: 'Terminal licences', from: 'licenses/VDO_TERMINAL_LICENSES.txt' },
  { title: 'GNU LGPL 3.0 (heic-to)', from: 'licenses/LGPL-3.0.txt' },
  { title: 'GNU GPL 3.0', from: 'licenses/GPL-3.0.txt' },
  { title: 'Inter (SIL Open Font License 1.1)', from: 'src/renderer/src/assets/fonts/Inter-OFL.txt' },
  { title: 'Geist Mono (SIL Open Font License 1.1)', from: 'src/renderer/src/assets/fonts/GeistMono-OFL.txt' },
  { title: 'Plus Jakarta Sans (SIL Open Font License 1.1)', from: 'src/renderer/src/assets/fonts/PlusJakartaSans-OFL.txt' },
  { title: 'JetBrains Mono (SIL Open Font License 1.1)', from: 'src/renderer/src/assets/fonts/JetBrainsMono-OFL.txt' },
];

const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * The window's page: a list of the documents and the chosen one's text. It runs no script and never navigates (Chromium
 * blocks a data: page from following even its own anchors): the list is labels for hidden radio buttons, and CSS shows
 * the document whose button is checked.
 */
export function acknowledgementsHtml(docs: { title: string; file: string; text: string }[]): string {
  return `<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${escape(t('shell.menu.acknowledgements'))}</title>
<style>
:root { color-scheme: light dark; --bg: ${WINDOW_BG.light}; --fg: #1c1917; --muted: #78716c; --line: #e7e5e4; --pick: #e7e5e4; }
@media (prefers-color-scheme: dark) { :root { --bg: ${WINDOW_BG.dark}; --fg: #e7e5e4; --muted: #a8a29e; --line: #27272a; --pick: #27272a; } }
* { box-sizing: border-box; }
body { margin: 0; display: flex; height: 100vh; background: var(--bg); color: var(--fg); font: 13px -apple-system, BlinkMacSystemFont, system-ui, sans-serif; }
nav { width: 260px; flex: none; padding: 16px 10px; border-right: 1px solid var(--line); overflow-y: auto; }
nav h1 { font-size: 11px; font-weight: 600; letter-spacing: .04em; text-transform: uppercase; color: var(--muted); margin: 0 8px 10px; }
nav label { display: block; padding: 6px 8px; border-radius: 6px; cursor: default; }
nav label:hover { background: var(--pick); }
input { display: none; }
main { flex: 1; min-width: 0; }
section { display: none; height: 100vh; overflow: auto; padding: 20px 24px; }
${docs.map((_, i) => `#pick-${i}:checked ~ main #doc-${i}`).join(', ')} { display: block; }
${docs.map((_, i) => `#pick-${i}:checked ~ nav [for=pick-${i}]`).join(', ')} { background: var(--pick); font-weight: 600; }
h2 { font-size: 15px; margin: 0 0 4px; }
.file { color: var(--muted); font-size: 12px; margin: 0 0 16px; }
pre { margin: 0; font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; white-space: pre-wrap; overflow-wrap: anywhere; }
</style></head>
<body>
${docs.map((_, i) => `<input type="radio" name="doc" id="pick-${i}"${i ? '' : ' checked'}>`).join('\n')}
<nav><h1>${escape(t('shell.menu.acknowledgements'))}</h1>
${docs.map((d, i) => `<label for="pick-${i}">${escape(d.title)}</label>`).join('\n')}
</nav>
<main>
${docs.map((d, i) => `<section id="doc-${i}"><h2>${escape(d.title)}</h2><p class="file">${escape(d.file)}</p><pre>${escape(d.text)}</pre></section>`).join('\n')}
</main>
</body></html>`;
}

/** Where a shipped text is: Contents/Resources/licenses/ in the app, the repository in development. */
const licensePath = (from: string) => (app.isPackaged ? join(process.resourcesPath, 'licenses', basename(from)) : join(__dirname, '../..', from));

function read(from: string): string {
  try {
    return readFileSync(licensePath(from), 'utf8');
  } catch {
    return t('shell.ack.missing', { file: basename(from) });
  }
}

let win: BrowserWindow | null = null;

export function showAcknowledgements(): void {
  if (win && !win.isDestroyed()) {
    win.show();
    win.focus();
    return;
  }
  win = new BrowserWindow({
    width: 940,
    height: 680,
    minWidth: 640,
    minHeight: 400,
    title: t('shell.menu.acknowledgements'),
    show: false,
    backgroundColor: WINDOW_BG[nativeTheme.shouldUseDarkColors ? 'dark' : 'light'],
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false, navigateOnDragDrop: false, devTools: false },
  });
  win.once('ready-to-show', () => win?.show());
  win.on('closed', () => {
    win = null;
  });
  const html = acknowledgementsHtml(LICENSE_FILES.map(({ title, from }) => ({ title, file: basename(from), text: read(from) })));
  void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
}
