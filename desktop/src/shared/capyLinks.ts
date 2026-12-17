// Capy codes in agent text as links. Capy's web app opens a thread or Captain only by its
// jam id (capy.ai/thread/jam_…; a code there is "not found") and an issue by its code (capy.ai/issues/LUM-7302), and
// Capy's API never hands out thread codes. So a code links to a stand-in that Kepler resolves when you open it, once per
// code: capy:resolveCode asks Capy which issue or thread it is. The Mac and phone apps share this file.
import { captainUrl } from './captains';
import { CAPY_WEB, capyWeb } from './config';

const CODE = /^[A-Z][A-Z0-9]{1,9}-\d+$/;
const standIn = (origin: string) => new RegExp(`^${origin.replace(/[./]/g, '\\$&')}/(?:threads\\?code=|thread/)([A-Za-z][A-Za-z0-9]{1,9}-\\d+)/?$`);
const STAND_IN = standIn(CAPY_WEB);

/** Capy's threads list: where a code Capy can't place opens, rather than a "not found" page. */
export const capyThreads = (): string => `${capyWeb()}/threads`;

/** Capy's Settings → API, where API keys are created. Capy shows a key only once, so a lost key is a new one made here. */
export const capyApiSettings = (): string => `${capyWeb()}/settings/api`;

/** A Capy issue's page; the route takes the code itself. */
export const capyIssueUrl = (code: string): string => `${capyWeb()}/issues/${code}`;

/** The link a code in agent text gets. Opened as is (copied, say), it lands on Capy's threads list. */
export const capyCodeUrl = (code: string): string => `${capyThreads()}?code=${code}`;

/**
 * The code a capyCodeUrl link stands in for, or in a hand-written capy.ai/thread/ORB-4 link; null for any other link.
 * Links on capy.ai always count, and so do links on the web address of the Capy server set in Settings (capyServer.ts).
 */
export function capyCodeOf(url: string): string | null {
  const web = capyWeb(), text = url.trim();
  return (STAND_IN.exec(text) ?? (web === CAPY_WEB ? null : standIn(web).exec(text)))?.[1]?.toUpperCase() ?? null;
}

/** Where Capy opens what capy:resolveCode found: the issue's page, the thread's page by its jam id, or null. */
export function capyPage(found: { issue: string } | { thread: string } | null): string | null {
  if (!found) return null;
  if ('issue' in found) return CODE.test(found.issue) ? capyIssueUrl(found.issue) : null;
  return /^[\w-]{1,128}$/.test(found.thread) && !CODE.test(found.thread) ? captainUrl(found.thread) : null;
}

const pages = new Map<string, Promise<string>>();

/**
 * The Capy page a code opens, asked of Capy once per code (and Capy server) and kept for the session. An answer of "not one Capy knows"
 * is kept and opens the threads list; a failed ask (offline, Capy down) opens the threads list this time and asks again next time.
 */
export function capyCodePage(code: string, resolve: ((code: string) => Promise<{ issue: string } | { thread: string } | null>) | undefined): Promise<string> {
  const key = `${capyWeb()} ${code}`, kept = pages.get(key);
  if (kept) return kept;
  if (!resolve || !CODE.test(code)) return Promise.resolve(capyThreads());
  const page = Promise.resolve(code).then(resolve).then(
    (found) => capyPage(found) ?? capyThreads(),
    () => {
      pages.delete(key);
      return capyThreads();
    },
  );
  pages.set(key, page);
  return page;
}
