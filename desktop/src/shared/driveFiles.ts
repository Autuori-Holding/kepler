// Capy Drive files named in Captain text: `[name](drive://<location>/<path>)` links, `~/.capy/drive/<location>/<path>`
// paths and inline code such as `reports/x.md` or `x-viral-formats-report.pdf`. Capy's API can't list a drive or read
// a file by path, so Kepler knows a drive file only from the chat itself: files Captains delivered with a message (their
// copies open in Kepler, by fileId) and drive files a Captain linked or wrote out in full. A link or full path is a drive
// file by how it's written. Inline code only counts when it names one of those files: the message's own first, then the
// rest of the chat, by path and then by a filename only one file has. Anything else (`foo.ts`, `npm run x`, a name two
// files share) stays code. Everything here is a lookup in what's on screen, so drawing a chat asks Capy for nothing.
// The Mac and phone apps share this file.
import { driveRef } from './ask';
import type { CaptainAttachment, CaptainMessage } from './captains';
import { capyWeb } from './config';
import { parseMarkdown, type Block, type Inline } from './markdown';

/** A drive file the chat knows of: where it lives in Capy Drive, and its copy on a message when a Captain delivered it. A folder's path ends in a slash. */
export interface DriveFile { name: string; location?: string; path?: string; fileId?: string; mediaType?: string; folder?: true }

const decode = (s: string): string => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** How Capy names a drive location (`user-juniper`, `captain-halcyon`, `project-orbit`). */
const LOCATION = /^[a-z][a-z\d-]*$/i;

/** A drive file from a `drive://<location>/<path>` link or its `~/.capy/drive/<location>/<path>` path, or null. */
export function driveLink(url: string): DriveFile | null {
  const bare = url.trim().split(/[?#]/)[0]!, ref = bare.endsWith('/') ? null : driveRef(bare);
  if (!ref) return null;
  const location = decode(ref.location), path = ref.path.split('/').map(decode).join('/');
  if (!LOCATION.test(location) || path.split('/').some((s) => s === '..' || s === '.' || s === '') || path.includes('\\')) return null;
  return { name: path.split('/').pop()!, location, path };
}

/** A drive folder from a link or path that ends in a slash (`drive://user-juniper/renders/launch/`), or null. Its path keeps the slash. */
export function driveFolder(url: string): DriveFile | null {
  const bare = url.trim().split(/[?#]/)[0]!;
  const f = /[^/]\/$/.test(bare) ? driveLink(bare.slice(0, -1)) : null;
  return f && { ...f, path: `${f.path}/`, folder: true };
}

/** A drive file or folder a link points at, or null for anything else. */
export const driveTarget = (url: string): DriveFile | null => driveLink(url) ?? driveFolder(url);

const LINK = /\]\((drive:\/\/[^)\s]+)\)|(drive:\/\/[^\s)\]>`'"]+)|((?:~|\/home\/[^/\s]+|\/Users\/[^/\s]+)\/\.capy\/drive\/[^\s)\]>`'"]+)/g;
/** The drive files a message's text links or writes out in full, in order and once each. */
export function linkedDriveFiles(text: string): DriveFile[] {
  const out: DriveFile[] = [];
  for (const m of text.matchAll(LINK)) {
    const f = driveLink((m[1] ?? m[2] ?? m[3])!.replace(/[.,;:!?]+$/, ''));
    if (f && !out.some((o) => same(o, f))) out.push(f);
  }
  return out;
}

const lower = (s?: string) => (s ?? '').toLowerCase();
const same = (a: DriveFile, b: DriveFile) => (!!a.fileId && a.fileId === b.fileId) || (!!a.path && a.path === b.path && lower(a.location) === lower(b.location));

/** A message's files as drive files: each delivered file, with where it lives in Drive when Capy says. */
export const messageDriveFiles = (files: readonly CaptainAttachment[] | undefined): DriveFile[] =>
  (files ?? []).map((f) => ({ name: f.name, mediaType: f.mediaType, ...(f.fileId ? { fileId: f.fileId } : {}), ...(f.location ? { location: f.location } : {}), ...(f.path ? { path: f.path } : {}) }));

/** Merges files that are the same drive file (a link and the copy delivered with it), keeping what each knows. */
function merged(list: DriveFile[]): DriveFile[] {
  const out: DriveFile[] = [];
  for (const f of list) {
    const i = out.findIndex((o) => same(o, f));
    if (i < 0) out.push(f);
    else out[i] = { ...f, ...out[i]! };
  }
  return out;
}

/** What one message can resolve against: its own files (delivered and linked), then the rest of the chat's. */
export interface DriveScope { own: DriveFile[]; chat: DriveFile[] }

/** Every drive file a chat knows of: the files on its messages and the drive files the Captain's messages link. */
export const chatDriveFiles = (messages: readonly Pick<CaptainMessage, 'text' | 'files' | 'mine'>[]): DriveFile[] =>
  merged(messages.flatMap((m) => [...messageDriveFiles(m.files), ...(m.mine ? [] : linkedDriveFiles(m.text))]));

/** One message's scope in a chat whose files are `chat` (from chatDriveFiles). */
export const messageScope = (m: Pick<CaptainMessage, 'text' | 'files' | 'mine'>, chat: DriveFile[]): DriveScope => ({ own: merged([...messageDriveFiles(m.files), ...(m.mine ? [] : linkedDriveFiles(m.text))]), chat });

/** Inline code that could be a file: one token ending in a name with an extension, or a folder path with one. */
const FILEISH = /^(?:[\w@.~+-]+\/)*[\w@+-][\w@.+-]*\.[A-Za-z0-9]{1,8}$/;
const only = (list: DriveFile[]) => {
  const hits = merged(list);
  return hits.length === 1 ? hits[0]! : hits.length ? null : undefined;
};

/**
 * Looks a drive file up in one list: by path (the whole path, `<location>/<path>`, or the end of a path at a folder
 * boundary), then by a filename only one file has. Undefined when nothing matches, null when it's ambiguous.
 */
function lookIn(list: DriveFile[], code: string): DriveFile | null | undefined {
  const want = code.replace(/^\.?\//, '');
  if (want.includes('/')) {
    const exact = only(list.filter((f) => f.path === want || (f.location && `${f.location}/${f.path}` === want)));
    if (exact !== undefined) return exact;
    const tail = only(list.filter((f) => f.path?.endsWith(`/${want}`)));
    if (tail !== undefined) return tail;
  }
  const name = want.split('/').pop()!;
  return only(list.filter((f) => (f.name === name || f.path?.split('/').pop() === name) && (!want.includes('/') || !f.path)));
}

/** The drive file inline code names in this scope, or null when it's ordinary code (see the top of this file). */
export function resolveDriveCode(code: string, scope: DriveScope): DriveFile | null {
  const text = code.trim(), explicit = driveLink(text);
  if (explicit) return find(explicit, scope);
  if (!FILEISH.test(text)) return null;
  for (const list of [scope.own, scope.chat]) {
    const hit = lookIn(list, text);
    if (hit !== undefined) return hit;
  }
  return null;
}

/** A linked drive file with its delivered copy when the chat has one (the same location and path, the message's own first). */
export function find(f: DriveFile, scope: DriveScope): DriveFile {
  const hits = [...scope.own, ...scope.chat].filter((o) => same(o, f)), hit = hits.find((o) => o.fileId) ?? hits[0];
  return hit ? { ...f, ...hit } : f;
}

/** Whether a drive file plays in place in the text: an MP4 or MOV the chat has Capy's copy of. */
export const playsInline = (f: DriveFile): boolean => !!f.fileId && !f.folder && (/^video\/(mp4|quicktime|x-m4v)$/.test(f.mediaType ?? '') || /\.(mp4|mov|m4v)$/i.test(f.name));

/** The videos a message's text plays in place (playsInline), so its file row can leave them out. Text that names no video isn't read. */
export function inlineVideos(m: Pick<CaptainMessage, 'text' | 'files' | 'mine'>, chat: DriveFile[]): DriveFile[] {
  const out: DriveFile[] = [];
  if (!/\.(mp4|mov|m4v)\b/i.test(m.text)) return out;
  const parts = (list: Inline[]) => list.forEach((p) => p.kind === 'file' && playsInline(p.file) && out.push(p.file));
  const walk = (list: Block[]): void =>
    list.forEach((b) => (b.kind === 'p' || b.kind === 'h' ? parts(b.parts) : b.kind === 'ul' || b.kind === 'ol' ? b.items.forEach(parts) : b.kind === 'table' ? [...b.head, ...b.rows.flat()].forEach(parts) : b.kind === 'quote' ? walk(b.blocks) : undefined));
  walk(withDriveFiles(parseMarkdown(m.text), messageScope(m, chat)));
  return out;
}

const fileInline = (text: string, file: DriveFile): Inline => ({ kind: 'file', text: text || file.name, file });

const BARE = /(?<![\w/:])drive:\/\/[^\s)\]>`'"<]+/g;
/** A plain text run with its bare `drive://` links turned into files and folders (trailing punctuation stays text). */
function bareLinks(text: string, scope: DriveScope): Inline[] {
  const out: Inline[] = [];
  let at = 0;
  for (const m of text.matchAll(BARE)) {
    const url = m[0].replace(/[.,;:!?]+$/, ''), f = driveTarget(url);
    if (!f) continue;
    if (m.index > at) out.push({ kind: 'text', text: text.slice(at, m.index) });
    out.push(fileInline(url, find(f, scope)));
    at = m.index + url.length;
  }
  if (at < text.length) out.push({ kind: 'text', text: text.slice(at) });
  return out;
}

/** Inline runs with drive links (to files and folders), bare drive:// links, drive pictures and inline code that names a drive file turned into files. */
export function inlineDriveFiles(list: Inline[], scope: DriveScope): Inline[] {
  return list.flatMap((p): Inline[] => {
    if (p.kind === 'text') return p.text.includes('drive://') ? bareLinks(p.text, scope) : [p];
    if (p.kind === 'link' || p.kind === 'image') {
      const f = p.kind === 'link' ? driveTarget(p.url) : driveLink(p.url);
      return [f ? fileInline(p.text, find(f, scope)) : p];
    }
    if (p.kind !== 'code') return [p];
    const f = resolveDriveCode(p.text, scope);
    return [f ? fileInline(p.text, f) : p];
  });
}

/** A message's blocks with its drive files drawn as files (inlineDriveFiles). */
export function withDriveFiles(blocks: Block[], scope: DriveScope): Block[] {
  const parts = (list: Inline[]) => inlineDriveFiles(list, scope);
  const walk = (list: Block[]): Block[] =>
    list.map((b) =>
      b.kind === 'p' || b.kind === 'h' ? { ...b, parts: parts(b.parts) }
      : b.kind === 'ul' || b.kind === 'ol' ? { ...b, items: b.items.map(parts) }
      : b.kind === 'table' ? { ...b, head: b.head.map(parts), rows: b.rows.map((r) => r.map(parts)) }
      : b.kind === 'quote' ? { ...b, blocks: walk(b.blocks) }
      : b,
    );
  return walk(blocks);
}

/** A slug as Capy names drive locations after their owner (`captain-halcyon`). */
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

type Named = { id: string; name: string };

/**
 * Where Capy's web app opens a drive file: your personal drive or the organization's on the Drive page, a project's
 * shared (project-…) or your personal (project-user-…) drive on that project's Drive page when `projects` has it, a
 * Captain's in that Captain's file pane when `captains` has it, and anything else on the Drive page.
 */
export function driveFileUrl(f: Pick<DriveFile, 'location' | 'path'>, captains: readonly Named[] = [], projects: readonly Named[] = []): string {
  const web = capyWeb();
  if (!f.location || !f.path) return `${web}/drive`;
  const file = encodeURIComponent(f.path), loc = f.location.toLowerCase();
  if (loc.startsWith('user-')) return `${web}/drive/personal?file=${file}`;
  if (loc.startsWith('org-')) return `${web}/drive/organization?file=${file}`;
  const mine = projects.find((p) => loc.startsWith(`project-user-${slug(p.name)}-`));
  if (mine) return `${web}/project/${encodeURIComponent(mine.id)}/drive/personal?file=${file}`;
  const shared = projects.find((p) => loc === `project-${slug(p.name)}`);
  if (shared) return `${web}/project/${encodeURIComponent(shared.id)}/drive/shared?file=${file}`;
  const captain = loc.startsWith('captain-') ? captains.find((c) => `captain-${slug(c.name)}` === loc) : undefined;
  if (captain) return `${web}/thread/${encodeURIComponent(captain.id)}?pane=${encodeURIComponent(`drive-file:${f.path}`)}`;
  return `${web}/drive`;
}

let projectList: { web: string; list: Promise<Named[]> } | null = null;
/**
 * driveFileUrl for a file Kepler opens: Capy's projects are asked for (capy:projects) only to open a project drive, once a
 * session for each Capy server; a failed ask opens the Drive page this time and asks again next time.
 */
export async function openDriveUrl(f: Pick<DriveFile, 'location' | 'path'>, captains: readonly Named[], source: { capyProjects?: () => Promise<Named[]> } | null | undefined): Promise<string> {
  if (!f.location?.toLowerCase().startsWith('project-') || !source?.capyProjects) return driveFileUrl(f, captains);
  const web = capyWeb();
  if (projectList?.web !== web) projectList = { web, list: source.capyProjects().catch(() => ((projectList = null), [])) };
  return driveFileUrl(f, captains, await projectList.list);
}

/**
 * The drive files a Captain's message links that it didn't deliver, as file chips under its text (the delivered ones
 * already show there). They open in Capy Drive, or in Kepler when another message in the chat carries their copy.
 */
export function linkedChips(m: Pick<CaptainMessage, 'text' | 'files' | 'mine'>, chat: DriveFile[]): (CaptainAttachment & { location?: string; path?: string })[] {
  if (m.mine) return [];
  const own = messageDriveFiles(m.files), scope = { own, chat };
  return linkedDriveFiles(m.text).flatMap((l) => {
    if (own.some((o) => same(o, l) || (!o.path && o.name === l.name))) return [];
    const f = find(l, scope);
    return [{ name: f.name, mediaType: f.mediaType ?? '', ...(f.fileId ? { fileId: f.fileId } : {}), location: l.location!, path: l.path! }];
  });
}
