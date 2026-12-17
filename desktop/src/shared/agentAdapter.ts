// The agent adapter contract (OSS design §2.3). Every agent Kepler connects (Capy, or an MCP agent such as the canvas agent) is one
// adapter, run in Convex actions (convex/adapters/). The apps draw threads and events, and ask an adapter's
// capabilities what the chat may offer, so no screen knows which backend it talks to.

import type { ModelChoice } from './capyModels';
import type { CapyServer } from './capyServer';

export type AgentKind = 'capy' | 'mcp';

/** What an adapter can do; the chat hides anything its connection can't. */
export interface AgentCapabilities {
  /** Can begin a new thread from Kepler. */
  start: boolean;
  /** Can send files. */
  attachments: boolean;
  /** Replies carry images, video or audio. */
  media: boolean;
  /** Structured questions or forms (agent questions, Capy forms). */
  questions: boolean;
  /** The agent reports "waiting on you". */
  needsYou: boolean;
  /** Threads have child threads (Capy crews). */
  crew: boolean;
  /** Issues or tasks the agent tracks, which feed In flight. */
  workItems: boolean;
  cancel: boolean;
}

/** A connected agent as the apps list it: what it is, what it's called, whether it works, and what its chat can offer. */
export interface AgentConnection {
  id: string;
  kind: AgentKind;
  label: string;
  status: 'active' | 'error';
  capabilities: AgentCapabilities;
  /** Why the connection isn't working, in words the apps show. */
  error?: string;
  /** Capy only: the Capy server set in Settings → Agents → Capy → Advanced; absent for Capy's own (src/shared/capyServer.ts). */
  server?: CapyServer;
}

/** Whether any connected agent tracks work items, which is all In flight shows; true until the list arrives, so it doesn't flicker away. */
export const offersWorkItems = (connections: readonly Pick<AgentConnection, 'capabilities'>[] | null): boolean => !connections || connections.some((c) => c.capabilities.workItems);

export type AgentThreadStatus = 'working' | 'waiting' | 'idle' | 'failed' | 'archived';

export type AgentAvatar = { image: string } | { emoji: string };

/** A thread as its agent says it is right now; a sync returns the whole state, never only what changed in it. */
export interface AgentThreadState {
  externalId: string;
  /** The thread this one belongs to (a Capy crew thread's Captain). */
  parentId?: string;
  title: string;
  status: AgentThreadStatus;
  needsYou: boolean;
  /** What the agent is waiting on you for, in its own words, while needsYou. */
  ask?: string;
  unread: boolean;
  lastActivityAt: number;
  avatar?: AgentAvatar;
  color?: string;
}

export interface AgentFile { fileId: string; name: string; mediaType?: string }

/** One message in a thread. `role` 'other' is another agent writing into it (a Capy peer or crew note). */
export interface AgentEvent {
  externalId: string;
  role: 'user' | 'agent' | 'other';
  text: string;
  at: number;
  files?: AgentFile[];
  /** The sender, for role 'other'. */
  senderId?: string;
  /** The clientKey Kepler sent the message under, so an outbox copy and the agent's copy are one message. */
  clientKey?: string;
  /** A question from the agent: the choices it offers, and you answer with one of them. */
  options?: string[];
}

/**
 * What one send came to. sent: the agent took it. queued: it holds the message (waking, or behind a running turn).
 * retry: refused for now, so the same clientKey goes again later. failed: anything else.
 */
export type SendOutcome = { kind: 'sent' } | { kind: 'queued' } | { kind: 'retry'; error: string; after?: number } | { kind: 'failed'; error: string; code?: string };

export interface UploadRef { fileId: string; name: string }

/** Where the app PUTs an attachment's bytes, so files never pass through Convex. */
export interface SignedPut { fileId: string; url: string; expiresAt: string }

/** One connected agent as an adapter receives it: `secret` is decrypted only inside internal actions and never leaves them. */
export interface AgentConn<Config> {
  id: string;
  kind: AgentKind;
  label: string;
  config: Config;
  secret?: string;
}

export interface AgentAdapter<Config> {
  kind: AgentKind;
  capabilities(config: Config): AgentCapabilities;
  /** Reconciles against the agent itself: the full current state of its threads, never only derived events. */
  sync(conn: AgentConn<Config>, cursor?: string): Promise<{ threads: AgentThreadState[]; events: AgentEvent[]; cursor?: string }>;
  /** A thread's newest events, oldest first, or the page before `before`; agents that only offer a feed (MCP) sync events instead. */
  read?(conn: AgentConn<Config>, threadId: string, before?: string): Promise<{ events: AgentEvent[]; before?: string; thread?: AgentThreadState }>;
  /** `model` (Capy only, the new agents panel) picks the model the message runs on; absent, the thread keeps its own. */
  send(conn: AgentConn<Config>, threadId: string, msg: { text: string; files?: UploadRef[]; clientKey: string; model?: ModelChoice }): Promise<SendOutcome>;
  start?(conn: AgentConn<Config>, brief: { text: string; title?: string; files?: UploadRef[]; clientKey: string }): Promise<{ threadId: string }>;
  answer?(conn: AgentConn<Config>, threadId: string, a: { itemId: string; answers: Record<string, string[]>; clientKey: string }): Promise<SendOutcome>;
  upload?(conn: AgentConn<Config>, f: { name: string; mimeType: string; bytes: number }): Promise<SignedPut>;
  mediaUrl?(conn: AgentConn<Config>, threadId: string, fileId: string): Promise<{ url: string; expiresAt: string }>;
  markRead?(conn: AgentConn<Config>, threadId: string, upTo: string): Promise<void>;
  cancel?(conn: AgentConn<Config>, threadId: string): Promise<void>;
}
