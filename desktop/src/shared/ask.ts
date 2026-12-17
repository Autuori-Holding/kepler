// Decision cards: a Captain asks you to approve something or pick between options by putting one marker per decision in
// its needs-you message, an HTML comment Capy's markdown doesn't draw:
//
//   <!-- kepler:ask {"id":"orbit-post","title":"Publish the Orbit post","summary":"One sentence.","options":[{"label":"Publish","reply":"go on orbit-post"},{"label":"Hold","reply":"no on orbit-post"}]} -->
//
// Kepler draws a card for each one, and tapping an option sends its reply as your message in the Captain's chat. Without
// options the card offers Approve ("go on <id or title>") and Deny ("no on <id or title>"). The format is written up in
// the PR that added it and in the Captain drive's handoffs/ask-card-format.md.
import { shipMarkers, shipRows, type ShipRow } from './ship';

/**
 * A picture on a decision card: `src` is an https URL or a Capy Drive file as `drive://<location>/<path>`, `alt` says
 * what it shows (and stands in for it when it can't load), and `fileId` is the drive file's copy on the Captain's
 * message once capy:view has matched it there, which is how Kepler gets a link to it.
 */
export interface AskImage { src: string; alt: string; fileId?: string }
/** One choice on a decision card and the exact message it sends, with the picture of what it picks when the Captain gave one. */
export interface AskOption { label: string; reply: string; image?: AskImage }
/**
 * One decision: `key` keeps it apart from its siblings (the marker's id, else its title as a slug), `ref` names it in
 * default replies (the id, else the title), and `options[0]` is the prominent one. `other` adds a free-text answer.
 */
export interface Ask { key: string; ref: string; title: string; summary: string; options: AskOption[]; other: boolean; images?: AskImage[] }
/**
 * A decision where it was asked: still waiting on you, what you chose (an option's label, or what you wrote), answered in
 * your own words (`said`, your message that named it), closed by the agent or replaced by a later copy (`by` and
 * `closedAt`, as on a ShipRow).
 */
export interface AskRow extends Ask { state: 'open' | 'chosen' | 'answered' | 'closed' | 'replaced'; chosen?: string; said?: string; by?: string; closedAt?: number }

/** The most options a card shows; later ones are dropped. */
export const ASK_OPTIONS_MAX = 5;
/** The most pictures a card shows above its options; later ones are dropped. */
export const ASK_IMAGES_MAX = 6;

const MARKER = /<!--\s*kepler:ask\b([\s\S]*?)-->/g;
const CLOSE = /<!--\s*kepler:close\b([\s\S]*?)-->/g;
const one = (s: unknown): string => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '');
const same = (a: string, b: string) => one(a).toLowerCase() === one(b).toLowerCase();
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

const DRIVE_PATH = /^(?:~|\/home\/[^/]+|\/Users\/[^/]+)?\/\.capy\/drive\/(.+)$/;
/** A Capy Drive file as `drive://<location>/<path>` (also from its ~/.capy/drive/<location>/<path> path), or null. */
export function driveRef(src: string): { location: string; path: string } | null {
  const rest = src.startsWith('drive://') ? src.slice(8) : DRIVE_PATH.exec(src)?.[1];
  const m = rest ? /^\/*([^/]+)\/+(.+?)\/*$/.exec(rest) : null;
  return m && !m[2]!.split('/').includes('..') ? { location: m[1]!, path: m[2]! } : null;
}

/** A marker's picture, given as its src or as {src, alt}: an https URL or a drive file. Anything else is left out, and the card still shows. */
function readImage(x: unknown): AskImage | null {
  const o = typeof x === 'string' ? { src: x } : x && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : null;
  const raw = one(o?.src);
  if (!raw) return null;
  const drive = driveRef(raw);
  let src = drive ? `drive://${drive.location}/${drive.path}` : '';
  if (!src) {
    try {
      if (new URL(raw).protocol === 'https:') src = raw;
    } catch {
      return null;
    }
  }
  if (!src) return null;
  const name = decodeURIComponent(src.split(/[?#]/)[0]!.split('/').pop() ?? '');
  return { src, alt: one(o?.alt) || name || 'Image' };
}

/** Approve and Deny, for a marker that names no options. */
export const defaultOptions = (ref: string): AskOption[] => [{ label: 'Approve', reply: `go on ${ref}` }, { label: 'Deny', reply: `no on ${ref}` }];

/**
 * The decisions in a message, in order. A marker that isn't valid JSON, has neither id nor title, repeats an earlier
 * decision's key, or lists options none of which has a label is skipped. An option without a reply sends
 * "<label> on <ref>"; the one marked `primary` (else the first) leads.
 */
export const askMarkers = (text: string): Ask[] => readAsks(text).asks;

/** Every decision marker in a message, read: the decisions as `askMarkers` gives them, and why each broken marker was skipped. */
function readAsks(text: string): { asks: Ask[]; broken: string[] } {
  const asks: Ask[] = [], broken: string[] = [];
  for (const [whole, json] of text.matchAll(MARKER)) {
    const skip = (why: string) => broken.push(`${whole.replace(/\s+/g, ' ').slice(0, 200)}: ${why}`);
    let v: Record<string, unknown>;
    try {
      v = JSON.parse(json!.trim()) as Record<string, unknown>;
    } catch {
      skip('not JSON');
      continue;
    }
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      skip('not a JSON object');
      continue;
    }
    const id = one(v.id), title = one(v.title) || id, ref = id || title, key = id || slug(title);
    if (!key) {
      skip('neither "id" nor "title"');
      continue;
    }
    if (asks.some((a) => a.key === key)) continue;
    if (v.options !== undefined && !Array.isArray(v.options)) {
      skip('"options" isn\'t a list');
      continue;
    }
    const listed = (Array.isArray(v.options) ? v.options : []).flatMap((o): (AskOption & { primary: boolean })[] => {
      if (!o || typeof o !== 'object') return [];
      const label = one((o as Record<string, unknown>).label);
      const image = readImage((o as Record<string, unknown>).image);
      return label ? [{ label, reply: one((o as Record<string, unknown>).reply) || `${label} on ${ref}`, primary: (o as Record<string, unknown>).primary === true, ...(image ? { image } : {}) }] : [];
    });
    const options = listed.filter((o, i) => !listed.slice(0, i).some((p) => same(p.label, o.label) || same(p.reply, o.reply))).slice(0, ASK_OPTIONS_MAX);
    if (Array.isArray(v.options) && v.options.length && !options.length) {
      skip('no option has a "label"');
      continue;
    }
    const lead = Math.max(0, options.findIndex((o) => o.primary));
    const ordered = options.length ? [options[lead]!, ...options.filter((_, i) => i !== lead)].map(({ primary: _, ...o }) => o) : defaultOptions(ref);
    const images = (Array.isArray(v.images) ? v.images : []).flatMap((x) => readImage(x) ?? []).slice(0, ASK_IMAGES_MAX);
    asks.push({ key, ref, title, summary: one(v.summary), options: ordered, other: v.other === true, ...(images.length ? { images } : {}) });
  }
  return { asks, broken };
}

/**
 * A card the agent closes itself because it got its answer some other way, in a later message of its own:
 * `<!-- kepler:close {"id":"orbit-post"} -->` for a decision (its id), or `{"repo":"lumen/site","number":244}` for a ship request.
 */
export type CardClose = { id: string } | { repo: string; number: number };

/** Every close marker in a message, read, and why each broken one was skipped. */
export function closeMarkers(text: string): { closes: CardClose[]; broken: string[] } {
  const closes: CardClose[] = [], broken: string[] = [];
  for (const [whole, json] of text.matchAll(CLOSE)) {
    let v: Record<string, unknown> | null = null;
    try {
      v = JSON.parse(json!.trim()) as Record<string, unknown>;
    } catch {}
    const id = v && typeof v === 'object' ? one(v.id) : '', repo = v && typeof v === 'object' ? one(v.repo) : '', number = v && typeof v === 'object' ? Number(v.number) : NaN;
    if (id) closes.push({ id });
    else if (/^[\w.-]+\/[\w.-]+$/.test(repo) && Number.isInteger(number) && number > 0) closes.push({ repo, number });
    else broken.push(`${whole.replace(/\s+/g, ' ').slice(0, 200)}: ${v ? 'needs "id", or "repo" and "number"' : 'not JSON'}`);
  }
  return { closes, broken };
}

/** Why each broken kepler:ship, kepler:ask and kepler:close marker in a message was skipped, so a Captain's typo doesn't pass unnoticed. */
export const brokenMarkers = (text: string): string[] => [...shipMarkers(text).broken, ...readAsks(text).broken, ...closeMarkers(text).broken];

/** A message without its decision and close markers, which only Kepler reads. */
export const stripAsk = (text: string): string => text.replace(MARKER, '').replace(CLOSE, '');

/** What "Other…" sends: the decision's name, a colon, and what you wrote. */
export const askOtherReply = (a: Pick<Ask, 'ref'>, answer: string): string => `${a.ref}: ${one(answer)}`;

/**
 * What one of your messages chose on a decision: an option's label, or what you wrote after "<ref>:", whether under
 * "Other…" or typed yourself (the decision named, so it answers that card even when it offers no Other…), or null.
 */
export function askDecision(text: string, a: Pick<Ask, 'ref' | 'options'>): string | null {
  const hit = a.options.find((o) => same(text, o.reply));
  if (hit) return hit.label;
  const t = one(text), head = `${one(a.ref)}:`;
  return t.toLowerCase().startsWith(head.toLowerCase()) && t.length > head.length ? t.slice(head.length).trim() : null;
}

/**
 * The decisions in a Captain message as the chat shows them, given your messages after it (oldest first). One you
 * answered shows what you chose. Every other one stays open until its own reply arrives: a message of yours about
 * something else, an answer to a sibling, or Capy no longer saying the Captain needs you doesn't close it.
 */
export function askRows(text: string, yours: readonly string[]): AskRow[] {
  return askMarkers(text).map((a): AskRow => {
    const chosen = yours.map((t) => askDecision(t, a)).find((x) => x !== null);
    return chosen != null ? { ...a, state: 'chosen', chosen } : { ...a, state: 'open' };
  });
}

/** Every card under a Captain message, ship requests and decisions together, each open until its own reply arrives. */
export function decisionCards(text: string, yours: readonly string[]): { ships: ShipRow[]; asks: AskRow[] } {
  return { ships: shipRows(text, yours), asks: askRows(text, yours) };
}

/** A file on a Captain message as far as card pictures go: its id, its name, and the drive file it is a copy of when the Captain delivered it by reference. */
export interface MessageFile { fileId: string; name?: string; location?: string; path?: string }

/**
 * A decision's drive pictures matched to the files on the Captain's message, so Kepler can ask Capy for a link: the
 * drive reference with the same location and path, else the only one with that path, else the only file with that
 * name. A drive picture the Captain didn't attach stays without a fileId and shows its alt text.
 */
export function linkAskImages(ask: AskRow, files: readonly MessageFile[]): AskRow {
  const link = (img: AskImage): AskImage => {
    const d = driveRef(img.src);
    if (!d || img.fileId) return img;
    const lower = (s?: string) => (s ?? '').toLowerCase(), name = d.path.split('/').pop()!;
    const only = (hits: readonly MessageFile[]) => (hits.length === 1 ? hits[0] : undefined);
    const hit = files.find((f) => lower(f.location) === lower(d.location) && f.path === d.path) ?? only(files.filter((f) => f.path === d.path)) ?? only(files.filter((f) => f.name === name));
    return hit ? { ...img, fileId: hit.fileId } : img;
  };
  if (!ask.images && !ask.options.some((o) => o.image)) return ask;
  return { ...ask, ...(ask.images ? { images: ask.images.map(link) } : {}), options: ask.options.map((o) => (o.image ? { ...o, image: link(o.image) } : o)) };
}

/** A decision's pictures in the order the lightbox pages through them: the card's own, then each option's with the option as its caption. */
export const askPictures = (ask: Pick<Ask, 'images' | 'options'>): (AskImage & { caption?: string })[] => [...(ask.images ?? []), ...ask.options.flatMap((o) => (o.image ? [{ ...o.image, caption: o.label }] : []))];
