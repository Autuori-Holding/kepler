// Which attachments Kepler hands to a Mac app, and the name it writes them under. A file's name comes from whoever sent
// it (Slack, Asana, an agent, a document), so it is cleaned first and its kind is read from the cleaned name.
import { extname } from 'node:path';
import { UNSAFE_NAME_CHARS } from '../shared/downloads';

/**
 * Kinds that open in a viewer or an editor and can't run code on their own: pictures, video, audio, PDF and text,
 * Office and iWork. Anything else (.command, .terminal, .app, .pkg, .sh, .scpt, .jar, .html, .svg, .zip…) is only
 * shown in Finder.
 */
const OPENS = new Set([
  ...['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'heif', 'avif', 'tif', 'tiff', 'bmp'],
  ...['mp4', 'mov', 'm4v', 'webm', 'mp3', 'm4a', 'wav', 'aac', 'aif', 'aiff', 'flac', 'caf'],
  ...['pdf', 'txt', 'md', 'csv', 'tsv', 'rtf', 'json', 'log'],
  ...['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'pages', 'numbers', 'key'],
]);

/** Kinds Windows Office opens with their macros (legacy .doc, .xls, .ppt) or embedded objects (.rtf): only shown in Explorer there. */
const HELD_ON_WINDOWS = new Set(['doc', 'xls', 'ppt', 'rtf']);

/** Whether Kepler opens a file of this (already cleaned) name in the computer's app for its kind. */
export function opensInApp(name: string): boolean {
  const kind = extname(name).slice(1).toLowerCase();
  return OPENS.has(kind) && !(process.platform === 'win32' && HELD_ON_WINDOWS.has(kind));
}

/**
 * A sender's file name made safe to write: no path parts, control or invisible characters (a right-to-left override
 * can show "invoice\u202Efdp.command" as "invoicecommand.pdf"), no leading or trailing dots and spaces, at most 200
 * characters with the extension kept.
 */
export function safeFileName(name: string): string {
  const clean = name
    .normalize('NFC')
    .replace(UNSAFE_NAME_CHARS, '')
    .replace(/[/:\\]/g, '-')
    .replace(/^[\s.]+|[\s.]+$/g, '');
  const ext = extname(clean);
  const short = clean.length <= 200 ? clean : clean.slice(0, 200 - ext.length) + ext;
  return short || 'file';
}
