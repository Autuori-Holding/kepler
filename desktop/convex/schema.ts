import { authTables } from '@convex-dev/auth/server';
import { defineSchema, defineTable } from 'convex/server';
import { v } from 'convex/values';
import { projectFields, sessionFields, tagFields, taskFields } from './validators';
import { documentFields, documentSummaryFields, folderFields } from './documents';
import { integrationTables } from './integrationsSchema';
import { agentTables } from './agentSchema';
import { modelProviderFields } from './models';
import { toolSourceFields } from './toolSources';

export default defineSchema({
  /** Convex Auth's accounts, sessions and tokens (convex/auth.ts). */
  ...authTables,
  /**
   * The deployment's one owner: the first account made on it (convex/auth.ts). `claimHash`, the SHA-256 of the last
   * claim code it accepted, is only on deployments from before claim codes lived in `claims`; nothing reads it now.
   */
  owner: defineTable({ userId: v.id('users'), at: v.number(), claimHash: v.optional(v.string()) }),
  /** The live pairing code, at most one: its SHA-256, who started it, when it dies, and wrong guesses so far (pairing.ts). */
  pairings: defineTable({ hash: v.string(), by: v.optional(v.id('authSessions')), expiresAt: v.number(), misses: v.number() }).index('by_hash', ['hash']),
  /**
   * The claim codes pnpm run setup minted, at most one live (claim.ts): its SHA-256, never the code; when it was minted
   * (it lasts an hour); whether each sign-in with it waits for the owner's yes in the setup terminal; and when it was used.
   */
  claims: defineTable({ hash: v.string(), mintedAt: v.number(), confirm: v.boolean(), usedAt: v.optional(v.number()) }).index('by_hash', ['hash']),
  /**
   * Sign-ins with a claim code that wait for the owner's answer (claim.ts): the SHA-256 of the request only the device
   * holds, the check number setup shows, the device's own name and platform, and the answer.
   */
  claimRequests: defineTable({
    claimId: v.id('claims'),
    hash: v.string(),
    check: v.string(),
    device: v.string(),
    platform: v.string(),
    at: v.number(),
    state: v.union(v.literal('waiting'), v.literal('approved'), v.literal('declined')),
  })
    .index('by_hash', ['hash'])
    .index('by_claim', ['claimId']),
  /** Each device that signed in, with a claim or a pairing code, for the notice every other signed-in device shows (account.ts). */
  signIns: defineTable({ at: v.number(), device: v.string(), platform: v.string(), via: v.union(v.literal('claim'), v.literal('pairing')) }).index('by_at', ['at']),
  /**
   * A name for each signed-in session, shown in Settings → Account (convex/account.ts), and the newest sign-in notice
   * it has dismissed.
   */
  devices: defineTable({ sessionId: v.id('authSessions'), name: v.string(), seenSignInsAt: v.optional(v.number()) }).index('by_session', ['sessionId']),
  ...integrationTables,
  ...agentTables,
  documents: defineTable(documentFields).index('by_updated', ['updatedAt']).index('by_folder', ['folderId']).index('by_parent', ['parentId']).searchIndex('search_content', { searchField: 'content' }),
  /** What documents:list shows of each document, kept in step at every write (documents.ts summarize). */
  documentSummaries: defineTable(documentSummaryFields).index('by_document', ['document']).index('by_updated', ['updatedAt']),
  folders: defineTable(folderFields).index('by_parent', ['parentId']),
  tasks: defineTable(taskFields).index('by_num', ['num']).index('by_session', ['sessionId']),
  sessions: defineTable(sessionFields).index('by_day', ['day']),
  projects: defineTable(projectFields),
  tags: defineTable(tagFields).index('by_name', ['name']),
  /** Unsent draft text for Captains, crew threads and agent chats, shared by the Mac and phone apps (convex/drafts.ts). */
  drafts: defineTable({ conv: v.string(), text: v.string(), updatedAt: v.number(), device: v.string() }).index('by_conv', ['conv']).index('by_updated', ['updatedAt']),
  /** Holds the last task number used, so the next task is YJ-(value + 1), and marks the document summaries complete (documents.ts). */
  counters: defineTable({ name: v.string(), value: v.number() }).index('by_name', ['name']),
  /** Model providers connected in Settings → Models (convex/models.ts). */
  modelProviders: defineTable(modelProviderFields).index('by_active', ['active']),
  /** Speech-to-text keys connected in Settings › Integrations (convex/voice.ts), sealed (tokens.ts). */
  voiceKeys: defineTable({ service: v.literal('elevenlabs'), apiKey: v.string(), createdAt: v.number() }).index('by_service', ['service']),
  /** The Firecrawl key plain Chats search the web on (convex/webSearch.ts), sealed (tokens.ts). */
  webKeys: defineTable({ service: v.literal('firecrawl'), apiKey: v.string(), createdAt: v.number() }).index('by_service', ['service']),
  /** MCP servers whose allowed tools Kepler Agent may call (convex/toolSources.ts). */
  toolSources: defineTable(toolSourceFields),
});
