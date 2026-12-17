// A generic MCP agent: any agent that speaks Kepler's agent-chat tool contract over MCP (Streamable HTTP, a bearer token).
// The transport is shared with Kepler's other MCP calls; the chat itself (turn events, sends, answers, uploads and media)
// lives in providers/canvas.ts, driven by the connection's config: its URL and its tool map. The agent is one config of it.
import type { AgentAdapter, AgentCapabilities, AgentConn, AgentEvent, AgentThreadState } from '../../src/shared/agentAdapter';
import { ProviderError } from '../providers/shared';
import * as chat from '../providers/canvas';
import type { McpAgent, McpAgentConfig } from './mcpClient';
import { CANVAS } from '../../src/shared/canvasAgent';

/** A thread is one chat: `<canvasId>/<chatId>`, since a chat id is unique only within its canvas. */
export const threadIdOf = (canvasId: string, chatId: string): string => `${canvasId}/${chatId}`;
function chatOf(threadId: string): { canvasId: string; chatId: string } {
  const at = threadId.lastIndexOf('/');
  if (at <= 0 || at === threadId.length - 1) throw new ProviderError('That isn’t a chat this agent knows', 400);
  return { canvasId: threadId.slice(0, at), chatId: threadId.slice(at + 1) };
}

/** A file on an event is signed with that event's id, so the adapter's file id carries both: `<eventId>/<fileId>`. */
const fileRef = (eventId: string, fileId: string): string => `${eventId}/${fileId}`;

const agentOf = (conn: AgentConn<McpAgentConfig>): McpAgent => {
  if (!conn.secret) throw new ProviderError(`${conn.config.label} isn’t connected yet`, 401);
  return { ...conn.config, token: conn.secret };
};

const STATUS = { working: 'working', ready: 'idle', question: 'waiting', failed: 'failed' } as const;

/** Each chat's state from its newest turn in the feed. The feed carries no read state, so Kepler keeps its own (unread is never set here). */
function threadsOf(items: chat.CanvasItem[]): AgentThreadState[] {
  const newest = new Map<string, chat.CanvasItem>();
  for (const i of items) {
    const id = threadIdOf(i[CANVAS].canvasId, i[CANVAS].chatId), was = newest.get(id);
    if (!was || i.createdAt >= was.createdAt) newest.set(id, i);
  }
  return [...newest].map(([externalId, i]): AgentThreadState => {
    const status = STATUS[i.kind as keyof typeof STATUS] ?? 'idle';
    return { externalId, title: i.context, status, needsYou: status === 'waiting', ...(status === 'waiting' ? { ask: i.title } : {}), unread: false, lastActivityAt: i.createdAt };
  });
}

/** Each turn as the agent's message, its outputs as files, and the files you sent on it as your message. */
function eventsOf(items: chat.CanvasItem[]): AgentEvent[] {
  return items.flatMap((i): AgentEvent[] => {
    const yours = i[CANVAS].attachments ?? [];
    const sent: AgentEvent[] = yours.length ? [{ externalId: `${i[CANVAS].turnId}:you`, role: 'user', text: '', at: i[CANVAS].startedAt ?? i.createdAt, files: yours.map((f) => ({ fileId: fileRef(f.eventId, f.fileId), name: f.name, ...(f.mimeType ? { mediaType: f.mimeType } : {}) })) }] : [];
    const files = i[CANVAS].outputs.map((o) => ({ fileId: fileRef(i[CANVAS].eventId, o.fileId), name: o.name, mediaType: o.kind }));
    return [...sent, { externalId: i[CANVAS].turnId, role: 'agent', text: i.body, at: i.createdAt, ...(files.length ? { files } : {}) }];
  });
}

const CAPABILITIES: AgentCapabilities = { start: true, attachments: true, media: true, questions: true, needsYou: true, crew: false, workItems: false, cancel: false };

export const mcpAdapter: AgentAdapter<McpAgentConfig> = {
  kind: 'mcp',
  capabilities: () => CAPABILITIES,

  /** The event feed since `cursor`, reconciled into every chat it touched; the agent's own feed is the source of truth. */
  async sync(conn, cursor) {
    const r = await chat.fetchInbox(agentOf(conn), cursor ? { cursor } : undefined);
    return { threads: threadsOf(r.items), events: eventsOf(r.items), ...(r.cursor ? { cursor: r.cursor } : {}) };
  },

  async send(conn, threadId, { text, files = [], clientKey }) {
    return chat.deliver(agentOf(conn), { ...chatOf(threadId), text, requestId: clientKey, ...(files.length ? { attachments: files.map((f) => ({ uploadId: f.fileId })) } : {}) });
  },

  async start(conn, { text, title, files = [], clientKey }) {
    const r = await chat.startChat(agentOf(conn), { requestId: clientKey, brief: text, ...(title ? { title } : {}), ...(files.length ? { attachments: files.map((f) => ({ uploadId: f.fileId })) } : {}) });
    return { threadId: threadIdOf(r.canvasId, r.chatId) };
  },

  async answer(conn, threadId, { itemId, answers, clientKey }) {
    try {
      await chat.answer(agentOf(conn), { ...chatOf(threadId), itemId, requestId: clientKey, answers });
      return { kind: 'sent' };
    } catch (e) {
      return chat.sendRefusal(e);
    }
  },

  async upload(conn, f) {
    const r = await chat.uploadCreate(agentOf(conn), { requestId: crypto.randomUUID(), name: f.name, mimeType: f.mimeType, bytes: Math.round(f.bytes) });
    return { fileId: r.uploadId, url: r.putUrl, expiresAt: r.expiresAt };
  },

  async mediaUrl(conn, _threadId, ref) {
    const at = ref.indexOf('/');
    if (at <= 0) throw new ProviderError('That file isn’t one this agent knows', 400);
    const r = await chat.mediaUrl(agentOf(conn), ref.slice(0, at), ref.slice(at + 1));
    return { url: r.url, expiresAt: typeof r.expiresAt === 'number' ? new Date(r.expiresAt).toISOString() : r.expiresAt };
  },
};
