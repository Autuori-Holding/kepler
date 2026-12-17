// The model picker's backend (Settings → General → New agents panel). The catalog is Capy's own (GET /v1/models),
// read through the Capy connection, so every model and provider Capy serves shows up without Kepler listing any. Kepler
// keeps the defaults: the workspace's (new chats), each agent's (a Captain's, which its crew threads inherit in Capy),
// and the Capy project new chats and agents are made in.
import { v, type Infer } from 'convex/values';
import type { CapyModelList, ModelChoice, ModelDefaults } from '../src/shared/capyModels';
import { internalMutation, type MutationCtx } from './_generated/server';
import { capyAction } from './capy';
import { capyRequest } from './adapters/capy';
import { modelChoice } from './integrationsSchema';
import { userMutation, userQuery } from './lib';

const _check: Infer<typeof modelChoice> extends ModelChoice ? true : never = true;
void _check;

/** Capy's model catalog for the key's owner, and the default a new thread would start on. */
export const list = capyAction({
  args: {},
  handler: async (_ctx, _args, conn): Promise<CapyModelList> => {
    const raw = await capyRequest<CapyModelList>(conn, '/models');
    return { items: raw.items, default: { modelId: raw.default.modelId, source: raw.default.source } };
  },
});

export const defaults = userQuery({
  args: {},
  handler: async (ctx): Promise<ModelDefaults> => {
    const rows = await ctx.db.query('agentDefaults').collect();
    const agents: Record<string, ModelChoice> = {};
    for (const r of rows) if (r.key.startsWith('agent:') && r.model) agents[r.key.slice(6)] = r.model;
    return { workspace: rows.find((r) => r.key === 'workspace')?.model ?? null, agents, projectId: rows.find((r) => r.key === 'project')?.projectId ?? null };
  },
});

/** Writes one default; `model: null` clears it back to Capy's own. */
export async function saveDefault(ctx: MutationCtx, key: string, patch: { model?: ModelChoice | null; projectId?: string | null }): Promise<void> {
  const row = await ctx.db.query('agentDefaults').withIndex('by_key', (q) => q.eq('key', key)).unique();
  const next = { key, at: Date.now(), model: patch.model === undefined ? row?.model : (patch.model ?? undefined), projectId: patch.projectId === undefined ? row?.projectId : (patch.projectId ?? undefined) };
  if (!next.model && !next.projectId) {
    if (row) await ctx.db.delete(row._id);
    return;
  }
  if (row) await ctx.db.replace(row._id, next);
  else await ctx.db.insert('agentDefaults', next);
}

const KEY = /^(workspace|agent:[A-Za-z0-9_-]{1,100})$/;

/** Sets the workspace's default model (`workspace`) or an agent's (`agent:<captain id>`). */
export const setDefault = userMutation({
  args: { target: v.string(), model: v.union(modelChoice, v.null()) },
  handler: async (ctx, { target, model }): Promise<null> => {
    if (!KEY.test(target)) throw new Error(`Unknown default ${target}`);
    await saveDefault(ctx, target, { model });
    return null;
  },
});

/** The Capy project new chats and agents are made in. */
export const setProject = userMutation({
  args: { projectId: v.union(v.string(), v.null()) },
  handler: async (ctx, { projectId }): Promise<null> => {
    await saveDefault(ctx, 'project', { projectId });
    return null;
  },
});

export const saveAgentDefault = internalMutation({
  args: { captainId: v.string(), model: modelChoice },
  handler: async (ctx, { captainId, model }): Promise<null> => {
    await saveDefault(ctx, `agent:${captainId}`, { model });
    return null;
  },
});
