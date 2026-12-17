// The MCP client Kepler's agents and tool calls share: Streamable HTTP with a bearer token, one session per caller.
import { fetchText, MB } from '../net';
import { ProviderError } from '../providers/shared';

const PROTOCOL = '2025-06-18';

/** The code of a tool call that may have run: the server never answered whether it did. */
export const UNSURE = 'mcp_unsure';

/** One MCP endpoint and the name its transport errors carry. */
export interface McpServer { url: string; label: string }

/**
 * The tool names an MCP agent offers, by role. The defaults are Kepler's agent-chat contract (docs/agent-cards.md lists
 * the payloads); `sessions` and `canvases` are optional extras an agent may offer.
 */
export interface McpAgentTools { start: string; send: string; events: string; answer: string; upload: string; mediaUrl: string; sessions?: string; canvases?: string }

export const DEFAULT_TOOLS: McpAgentTools = { start: 'chat_start', send: 'chat_send', events: 'chat_events_list', answer: 'chat_answer', upload: 'upload_create', mediaUrl: 'media_url' };

/** An MCP agent connection's config: never secret, stored on its connection row (`agent`). */
export interface McpAgentConfig extends McpServer { kind: 'mcp'; tools: McpAgentTools }

/** A config with the connection's token, as the chat calls take it. */
export type McpAgent = McpAgentConfig & { token: string };

/** One JSON-RPC message to the MCP endpoint, reading either a JSON body or the matching SSE `data:` frame. */
async function rpc(server: McpServer, headers: Record<string, string>, message: { id?: number; method: string; params?: unknown }): Promise<{ result: any; session: string | null }> {
  const { res, text } = await fetchText(server.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', ...message }) }, { name: server.label, timeoutMs: 90_000, maxBytes: 4 * MB });
  if (res.status === 401) throw new ProviderError(`${server.label} 401: sign in to ${server.label} again from Kepler settings`, 401);
  if (!res.ok) throw new ProviderError(`${server.label} ${res.status}${text ? `: ${text.slice(0, 120)}` : ''}`, res.status, undefined, Number(res.headers.get('retry-after')) || undefined);
  if (message.id === undefined) return { result: null, session: res.headers.get('mcp-session-id') };
  const frames = (res.headers.get('content-type') ?? '').includes('text/event-stream')
    ? text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim())
    : [text];
  for (const frame of frames) {
    let body: any;
    try { body = JSON.parse(frame); } catch { continue; }
    if (body?.id !== message.id) continue;
    if (body.error) throw new ProviderError(`${server.label}: ${body.error.message ?? 'request failed'}`, 400);
    return { result: body.result, session: res.headers.get('mcp-session-id') };
  }
  throw new ProviderError(`${server.label} sent an unreadable reply`, 502);
}

/** What a refused tool call says: servers answer {"ok":false,"message":…}, which the apps show as is. */
const refusal = (text: string | undefined): { code?: string; message?: string; retryAfter?: number; retryable?: boolean } => {
  try {
    const j = JSON.parse(text ?? '') as { error?: unknown; message?: string; retryable?: unknown; retry_after_seconds?: unknown; details?: { retryable?: unknown; retry_after_seconds?: unknown } };
    const wait = Number(j.retry_after_seconds ?? j.details?.retry_after_seconds);
    return { code: typeof j.error === 'string' ? j.error : undefined, message: j.message ?? text, retryAfter: wait > 0 ? wait : undefined, retryable: j.retryable === true || j.details?.retryable === true || undefined };
  } catch {
    return { message: text };
  }
};

export type ToolCall = <T>(name: string, args: Record<string, unknown>, label?: string) => Promise<T>;

/**
 * Calls on one MCP session: the first call initializes it and every later one, several at once included, reuses it,
 * which saves two of the three round trips a call otherwise takes. A failed initialize is tried again by the next call.
 * `label` names the tool's service in a refusal; the sign-in and transport errors carry the server's label. When
 * tools/call itself fails on the way (a 5xx, a dropped connection) nobody knows whether the tool ran, so the error is
 * coded UNSURE and a write must not be sent again.
 */
export function session(server: McpServer, token: string): ToolCall {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': PROTOCOL };
  let next = 1;
  let ready: Promise<void> | undefined;
  const open = async () => {
    const init = await rpc(server, headers, { id: next++, method: 'initialize', params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'kepler', version: '1.0.0' } } });
    if (init.session) headers['Mcp-Session-Id'] = init.session;
    await rpc(server, headers, { method: 'notifications/initialized' });
  };
  return async <T>(name: string, args: Record<string, unknown>, label = server.label): Promise<T> => {
    await (ready ??= open().catch((e: unknown) => {
      ready = undefined;
      throw e;
    }));
    return await tool<T>(server, headers, next++, name, args, label);
  };
}

/** One tool call on a fresh session. */
export const call = <T>(server: McpServer, token: string, name: string, args: Record<string, unknown>, label = server.label): Promise<T> => session(server, token)<T>(name, args, label);

async function tool<T>(server: McpServer, headers: Record<string, string>, id: number, name: string, args: Record<string, unknown>, label: string): Promise<T> {
  const { result } = await rpc(server, headers, { id, method: 'tools/call', params: { name, arguments: args } }).catch((e: unknown) => {
    if (e instanceof ProviderError && e.status < 500) throw e;
    throw new ProviderError(e instanceof Error ? e.message : String(e), e instanceof ProviderError ? e.status : 504, UNSURE, e instanceof ProviderError ? e.retryAfter : undefined);
  });
  const text = result?.content?.find((c: any) => c?.type === 'text')?.text;
  const { code, message, retryAfter, retryable } = refusal(text), why = message ?? 'the request was refused';
  if (result?.isError) throw new ProviderError(why.startsWith(label) ? why : `${label}: ${why}`, 400, code, retryAfter, retryable);
  if (result?.structuredContent) return result.structuredContent as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ProviderError(`${label} sent an unreadable reply`, 502, UNSURE);
  }
}
