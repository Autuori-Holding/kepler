// Settings › Kepler Agent: the standing instructions and skills every Kepler Agent run gets (src/shared/agentGuidance.ts
// has the rules and the prompt). Workspace instructions start as the built-in default until edited, so a newer default
// reaches an account that never changed them; personal ones start empty. Skills are rows with their SKILL.md and files.
import { ConvexError, v } from 'convex/values';
import type { Doc } from './_generated/dataModel';
import type { QueryCtx } from './_generated/server';
import { userMutation, userQuery } from './lib';
import { DEFAULT_WORKSPACE, instructionsProblem, skillProblem, SKILLS_MAX, type Guidance, type InstructionScope } from '../src/shared/agentGuidance';

const scope = v.union(v.literal('workspace'), v.literal('personal'));
const fileArg = v.object({ path: v.string(), text: v.string() });

const row = (ctx: QueryCtx, s: InstructionScope) => ctx.db.query('agentInstructions').withIndex('by_scope', (q) => q.eq('scope', s)).first();

/** Both levels of instructions and the skills, as a run uses them (every skill, or only the enabled ones). */
export async function loadGuidance(ctx: QueryCtx, all = false): Promise<Guidance & { rows: Doc<'agentSkills'>[] }> {
  const [workspace, personal, skills] = await Promise.all([row(ctx, 'workspace'), row(ctx, 'personal'), ctx.db.query('agentSkills').collect()]);
  const rows = skills.filter((s) => all || s.enabled).sort((a, b) => a.name.localeCompare(b.name));
  return {
    workspace: workspace ? { text: workspace.text, updatedAt: workspace.updatedAt } : { text: DEFAULT_WORKSPACE, isDefault: true },
    personal: personal ? { text: personal.text, updatedAt: personal.updatedAt } : { text: '' },
    skills: rows.map((s) => ({ name: s.name, description: s.description, body: s.body, ...(s.files?.length ? { files: s.files } : {}) })),
    rows,
  };
}

/** What Settings › Kepler Agent shows: both levels (and the default workspace text, for Reset) and every skill. */
export const settings = userQuery({
  args: {},
  handler: async (ctx) => {
    const g = await loadGuidance(ctx, true);
    return {
      workspace: g.workspace,
      personal: g.personal,
      defaultWorkspace: DEFAULT_WORKSPACE,
      skills: g.rows.map((s) => ({ _id: s._id as string, name: s.name, description: s.description, body: s.body, files: s.files ?? [], enabled: s.enabled, updatedAt: s.updatedAt })),
    };
  },
});

/**
 * Saves one level. The workspace text set back to exactly the default goes back to following the default; an empty
 * personal level is removed. Answers what the level is now.
 */
export const setInstructions = userMutation({
  args: { scope, text: v.string() },
  handler: async (ctx, { scope: s, text }) => {
    const problem = instructionsProblem(text);
    if (problem) throw new ConvexError(problem);
    const had = await row(ctx, s);
    const follows = s === 'workspace' ? text.trim() === DEFAULT_WORKSPACE.trim() : !text.trim();
    if (follows) {
      if (had) await ctx.db.delete(had._id);
      return null;
    }
    const now = Date.now();
    if (had) await ctx.db.patch(had._id, { text, updatedAt: now });
    else await ctx.db.insert('agentInstructions', { scope: s, text, updatedAt: now });
    return null;
  },
});

/** Adds a skill, or saves one in place by id; an edit without `files` keeps the files it has. Names are unique, like folders. */
export const saveSkill = userMutation({
  args: { id: v.optional(v.string()), name: v.string(), description: v.string(), body: v.string(), files: v.optional(v.array(fileArg)), enabled: v.optional(v.boolean()) },
  handler: async (ctx, { id, name, description, body, files, enabled }) => {
    const own = id ? ctx.db.normalizeId('agentSkills', id) : null, had = own && (await ctx.db.get(own));
    if (id && !had) throw new ConvexError('That skill was deleted');
    const kept = files ?? (had ? had.files : undefined) ?? [];
    const input = { name: name.trim(), description: description.trim(), body: body.trim(), files: kept.map((f) => ({ path: f.path.trim().replace(/^\.\//, ''), text: f.text })) };
    const problem = skillProblem(input);
    if (problem) throw new ConvexError(problem);
    const clash = await ctx.db.query('agentSkills').withIndex('by_name', (q) => q.eq('name', input.name)).first();
    if (clash && clash._id !== own) throw new ConvexError(`There's already a skill named ${input.name}`);
    const now = Date.now();
    const fields = { ...input, ...(input.files.length ? {} : { files: undefined }) };
    if (own) {
      await ctx.db.patch(own, { ...fields, ...(enabled !== undefined ? { enabled } : {}), updatedAt: now });
      return { id: own as string };
    }
    if ((await ctx.db.query('agentSkills').collect()).length >= SKILLS_MAX) throw new ConvexError(`Kepler Agent holds at most ${SKILLS_MAX} skills. Delete one first`);
    return { id: (await ctx.db.insert('agentSkills', { ...fields, enabled: enabled ?? true, createdAt: now, updatedAt: now })) as string };
  },
});

export const setSkillEnabled = userMutation({
  args: { id: v.string(), enabled: v.boolean() },
  handler: async (ctx, { id, enabled }) => {
    const own = ctx.db.normalizeId('agentSkills', id), s = own && (await ctx.db.get(own));
    if (!s) throw new ConvexError('That skill was deleted');
    if (s.enabled !== enabled) await ctx.db.patch(s._id, { enabled });
    return null;
  },
});

export const deleteSkill = userMutation({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const own = ctx.db.normalizeId('agentSkills', id), s = own && (await ctx.db.get(own));
    if (s) await ctx.db.delete(s._id);
    return null;
  },
});
