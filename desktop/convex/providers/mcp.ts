// A small client for remote MCP servers (the streamable HTTP transport), for Kepler Agent's tool sources: list a server's
// tools when it's connected, then call the ones the user allowed. Each call opens its own session: initialize, then
// one request, with the user's bearer token when they gave one.
import { fetchText, MB } from '../net';
import { convexOverlay } from '../overlay';
import { ProviderError } from './shared';

const PROTOCOL = '2025-06-18';

export interface McpServer { url: string; token?: string }
export interface McpTool { name: string; description?: string; inputSchema?: unknown; annotations?: { readOnlyHint?: boolean; title?: string } }

/** An MCP server URL as typed (https, or http for a local server: see urlRefusal), or null when it isn't one. */
export function cleanServerUrl(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
  } catch {
    return null;
  }
}

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/** One JSON-RPC request. An HTTP error says only its status, never the server's reply. */
async function rpc(s: McpServer, session: string | null, message: { id?: number; method: string; params?: unknown }): Promise<{ result: any; session: string | null }> {
  const host = hostOf(s.url);
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': PROTOCOL };
  if (s.token) headers.authorization = `Bearer ${s.token}`;
  if (session) headers['mcp-session-id'] = session;
  const { res, text } = await fetchText(s.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', ...message }) }, { name: host, timeoutMs: 60_000, maxBytes: MB, userUrl: true });
  if (res.status === 401 || res.status === 403) throw new ProviderError(`${host} refused the token (${res.status})`, res.status);
  if (!res.ok) throw new ProviderError(`${host} answered ${res.status}`, res.status);
  const next = res.headers.get('mcp-session-id') ?? session;
  if (message.id === undefined) return { result: null, session: next };
  const frames = (res.headers.get('content-type') ?? '').includes('text/event-stream') ? text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()) : [text];
  for (const frame of frames) {
    let body: any;
    try {
      body = JSON.parse(frame);
    } catch {
      continue;
    }
    if (body?.id !== message.id) continue;
    if (body.error) throw new ProviderError(`${host}: ${body.error.message ?? 'request failed'}`, 400);
    return { result: body.result, session: next };
  }
  throw new ProviderError(`${host} sent an unreadable reply`, 502);
}

/** Opens a session and runs `work` with a request function on it. */
async function session<T>(s: McpServer, work: (request: (method: string, params?: unknown) => Promise<any>) => Promise<T>): Promise<T> {
  let id = 1;
  const init = await rpc(s, null, { id: id++, method: 'initialize', params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'kepler', version: '1' } } });
  let sid = init.session;
  sid = (await rpc(s, sid, { method: 'notifications/initialized' })).session;
  return work(async (method, params) => (await rpc(s, sid, { id: id++, method, params })).result);
}

/** Every tool the server offers (up to 10 pages). */
export function listTools(s: McpServer): Promise<McpTool[]> {
  return session(s, async (request) => {
    const out: McpTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const r = await request('tools/list', cursor ? { cursor } : {});
      for (const t of r?.tools ?? []) if (typeof t?.name === 'string') out.push(t);
      cursor = r?.nextCursor;
      if (!cursor) break;
    }
    return out;
  });
}

/**
 * Calls one tool and returns its text content; a tool error becomes a ProviderError with the tool's own words. A call
 * the overlay's guard refuses on a server it guards (`guarded`) is refused before anything is sent.
 */
export async function callTool(s: McpServer, name: string, args: Record<string, unknown>, guarded = false): Promise<string> {
  const refused = guarded ? convexOverlay.guard?.refuses(name, args) : null;
  if (refused) throw new ProviderError(refused, 403);
  return session(s, async (request) => {
    const r = await request('tools/call', { name, arguments: args });
    const parts: string[] = [];
    for (const c of r?.content ?? []) {
      if (c?.type === 'text' && typeof c.text === 'string') parts.push(c.text);
      else if (c?.type === 'resource' && typeof c.resource?.text === 'string') parts.push(c.resource.text);
    }
    if (!parts.length && r?.structuredContent !== undefined) parts.push(JSON.stringify(r.structuredContent));
    const text = parts.join('\n').trim();
    if (r?.isError) throw new ProviderError(text || `${name} failed`, 400);
    return text;
  });
}

