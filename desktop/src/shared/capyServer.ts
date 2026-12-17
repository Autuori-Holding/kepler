// An opt-in Capy server, for a Capy environment other than production (Settings → Agents → Capy → Advanced). Empty, as
// it ships, Kepler talks to Capy's own: pages and links on CAPY_WEB, and the API at CAPY_API_URL, else CAPY_API. Set, both
// come from it. Capy documents only production's pair (capy.ai, and api.capy.ai/api/v1 since the API moved off the web
// origin), so an API address can't be worked out from a web address, and the setting takes both. The Mac sets it with
// the key, and the phone follows what the Mac saved (agents:connections). Only https addresses are taken.
import { CAPY_API, CAPY_WEB } from './config';

export type CapyServer = { web: string; api: string };

/** Why a Capy server can't be saved: only one address given, not https, or a web address with a path. */
export type CapyServerProblem = 'both' | 'https' | 'web';

/** The problems in words, for the backend's errors; the apps show their own translations (settings.agents.capyServer…). */
export const CAPY_SERVER_PROBLEMS: Record<CapyServerProblem, string> = {
  both: 'Give both the Capy web address and the Capy API address, or neither',
  https: 'A Capy server address must be a full https:// address',
  web: 'Give the Capy web address on its own, with no path',
};

/** An https address with nothing a server address shouldn't carry (a user name, query or fragment), or null. */
function httpsUrl(text: string): URL | null {
  try {
    const u = new URL(text.trim());
    return u.protocol === 'https:' && !u.username && !u.password && !u.search && !u.hash && !text.trim().endsWith('?') && !text.trim().endsWith('#') ? u : null;
  } catch {
    return null;
  }
}

/**
 * The Capy server two typed addresses name: null with both empty, or with production's own pair, so nothing is stored
 * for Capy's own servers; a problem otherwise. The web address keeps only its origin and the API address loses any
 * trailing slash, so Kepler appends paths the same way it does to CAPY_API.
 */
export function capyServerOf(webText: string, apiText: string): { server: CapyServer | null } | { problem: CapyServerProblem } {
  const webIn = webText.trim(), apiIn = apiText.trim();
  if (!webIn && !apiIn) return { server: null };
  if (!webIn || !apiIn) return { problem: 'both' };
  const w = httpsUrl(webIn), a = httpsUrl(apiIn);
  if (!w || !a) return { problem: 'https' };
  if (w.pathname !== '/') return { problem: 'web' };
  const server = { web: w.origin, api: a.origin + a.pathname.replace(/\/+$/, '') };
  return server.web === CAPY_WEB && server.api === CAPY_API ? { server: null } : { server };
}

/** The host a Capy API address names, for errors that say which server answered. */
export const capyHost = (api: string): string => {
  try {
    return new URL(api).host;
  } catch {
    return api;
  }
};
