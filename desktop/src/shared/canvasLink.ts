// Links to one agent chat. The agent's tools hand out an https chat_url (<its web home>?board=<canvas>&chat=<chat>)
// that opens it on the web; Kepler opens the same link in Agents instead, and answers vdo://<agent id>?board=…&chat=… from
// outside the app. The Mac and phone apps share this file.
import { agentHome, type ChatRef } from './agents';
import { CANVAS } from './canvasAgent';

/** The agent's web home as its host and its path without a trailing slash; null without one. */
function home(): { host: string; path: string } | null {
  try {
    const u = new URL(agentHome());
    return { host: u.hostname, path: u.pathname.replace(/\/+$/, '') };
  } catch {
    return null;
  }
}

function param(query: string, name: string): string | null {
  for (const pair of query.split('&')) {
    const at = pair.indexOf('=');
    if (at < 0 || pair.slice(0, at) !== name) continue;
    try {
      return decodeURIComponent(pair.slice(at + 1).replace(/\+/g, ' ')).trim() || null;
    } catch {
      return null;
    }
  }
  return null;
}

/** The chat a link points at, or null when it isn't a link to one agent chat. */
export function canvasChatRef(url: string): ChatRef | null {
  const m = /^(?:https:\/\/([^/?#]+)([^?#]*)|vdo:\/\/([^/?#]+)\/?)\?([^#]*)/i.exec(url.trim());
  if (!m) return null;
  const h = home();
  if (m[1] !== undefined ? !h || m[1].toLowerCase() !== h.host || m[2]!.replace(/\/+$/, '') !== h.path : m[3]!.toLowerCase() !== CANVAS) return null;
  const canvasId = param(m[4]!, 'board'), chatId = param(m[4]!, 'chat');
  return canvasId && chatId ? { canvasId, chatId } : null;
}

/** The chat a chat key (`${CANVAS}:<canvas>:<chat>`) names. */
export function chatRefOf(key: string): ChatRef | null {
  const m = key.startsWith(`${CANVAS}:`) ? /^[^:]+:([^:]+):(.+)$/.exec(key) : null;
  return m ? { canvasId: m[1], chatId: m[2] } : null;
}

/** Where a chat opens on the web, for when Kepler doesn't have it. */
export const canvasChatUrl = (ref: ChatRef): string => `${agentHome()}?board=${encodeURIComponent(ref.canvasId)}&chat=${encodeURIComponent(ref.chatId)}`;
