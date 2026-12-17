// What only this repo's own deployment carries: the values in Kepler/private/convex.ts. A deployment built without
// private/ has none of them, so it has no MCP agent to sign in to, nothing answers until a model is connected in
// Settings → Models, Kepler Agent has no built-in docs tools, and voice runs on the keys set in Settings or the env.
import values from '@private/convex';
import type { McpAgentConfig } from './adapters/mcpClient';
import type { Found, Page } from './providers/firecrawl';
import type { ChatTurn, GenerateOptions, Generated } from './providers/models';
import type { ReasoningMode } from '../src/shared/capyModels';
import type { ActionCtx, QueryCtx } from './_generated/server';
import type { Transcript } from './voice';
import type { AgentCall, DocRef, ToolSpec } from '../src/shared/agent';
import type { SourceGuard } from '../src/shared/toolTrust';

/** An MCP agent this deployment signs in to with OAuth (providers/canvas.ts), kept on its connection row (provider CANVAS). */
export interface AgentOverlay {
  /** What Settings, Agents and the Inbox call it. */
  name: string;
  /** Its OAuth server: a public client (PKCE, the id in its <id>_CLIENT_ID env var), and the resource its tokens are for. */
  oauth: { authorize: string; token: string; resource: string };
  /** Its MCP endpoint and tool map, written onto each of its connection rows. */
  config: McpAgentConfig;
  /** Where it opens on the web. */
  web: string;
  /** Where one of its canvases opens on the web. */
  canvasUrl(canvasId: string): string;
}

/** Read tools Kepler Agent gets for docs only this deployment can reach, run on the agent connection's token. */
export interface DocsOverlay {
  /** What Settings › MCP servers calls them. */
  name: string;
  /** The tools (group 'docs'), each with its line for the system prompt. */
  tools: ToolSpec[];
  /** The clause the prompt's opening line adds for them, and the section that says how to use them. */
  intro: string;
  section(captains: boolean): string;
  /** Runs one: what the model sees, the docs the answer may cite, and the step line the chat shows. */
  run(token: string, call: AgentCall): Promise<{ text: string; docs: DocRef[]; step: string }>;
}

/**
 * Web search for plain Chats run by the workspace on the agent connection's token, used while no Firecrawl key is set
 * (convex/webSearch.ts). `refused` says whether an error means the workspace doesn't serve it (yet), as opposed to one
 * search or page failing.
 */
export interface WebOverlay {
  search(token: string, query: string, limit: number): Promise<Found[]>;
  scrape(token: string, url: string): Promise<Page>;
  refused(e: unknown): boolean;
}

/** One of the house model's choices: its id (naming its company), its name, an older id a saved pick may hold, and the efforts it takes when known. */
export interface HouseModel { id: string; label: string; alias?: string; efforts?: ReasoningMode[] }

export interface ConvexOverlay {
  agent?: () => AgentOverlay;
  /**
   * The model that answers on the agent connection's token while no provider in Settings › Chats is active. `model` is the
   * one it uses unless a chat or the default chat model picked another of `models`; `generate` gets the pick as
   * `options.model`. Without `models`, `model` is the only one. A model's id names its company (anthropic/claude-sonnet-5.5)
   * so the pickers draw its mark and Capy's name for it; `alias` is an older id a saved pick may still hold. `efforts`
   * are the reasoning efforts it takes, when fewer than Capy's catalog lists for a model; a model's own `efforts`, when
   * it names them, are exactly the ones that model takes. `generate` gets the pick's as `options.effort`. `catalog`
   * reads the models it serves right now (convex/models.ts keeps the last answer for a few minutes); `models` stands in
   * until it first answers and whenever it can't.
   */
  model?: { id: string; name: string; model: string; models?: HouseModel[]; efforts?: ReasoningMode[]; catalog?(token: string): Promise<HouseModel[]>; generate(token: string, messages: ChatTurn[], options: GenerateOptions & { model?: string }): Promise<Generated | null> };
  /** Voice input while no ElevenLabs key is connected (convex/voice.ts); null when it can't answer, so Gemini Flash is tried. */
  transcribe?: (ctx: ActionCtx, audio: ArrayBuffer, mimeType: string) => Promise<Transcript | null>;
  /** Whether transcribe can answer now, and the name Settings › Integrations shows for it. */
  transcribeStatus?: (ctx: QueryCtx) => Promise<{ name: string } | null>;
  docs?: DocsOverlay;
  web?: WebOverlay;
  /** Tool sources it holds to asking first, and calls it refuses (src/shared/toolTrust.ts). */
  guard?: SourceGuard;
}

export const convexOverlay: ConvexOverlay = values;
