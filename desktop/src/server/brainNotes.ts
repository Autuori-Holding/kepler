// Reads and writes the four Brains of one project through the control plane. The desktop holds one
// service session for the control plane, so who may reach which scope is decided here.
import type { RequestHandler, Response, Router } from 'express';
import { BRAIN_NOTE_KINDS, type BrainNoteRecord, type BrainNoteScope, type BrainNotesView } from '../shared/brainNotes';

export interface BrainNotesGateway {
  configured: () => boolean;
  /** The control-plane project that mirrors this desktop project, if it exists. */
  projectId: (projectName: string) => Promise<string | null | undefined>;
  team: (controlPlaneProjectId: string) => Promise<{
    teamId: string;
    agents: Array<{ id: string; name: string; role: string }>;
  } | null>;
  brain: <T>(path: string, method?: 'GET' | 'POST' | 'PATCH', body?: unknown) => Promise<T>;
}

export interface BrainNotesUser {
  id: string;
  role: string;
}

interface Request {
  params: Record<string, string | string[] | undefined>;
  body?: unknown;
  autcirUser?: unknown;
}

export interface BrainNotesDeps {
  gateway: BrainNotesGateway;
  read: RequestHandler;
  write: RequestHandler;
  /** Returns the project name when the user may see it; otherwise answers the request and returns null. */
  project: (req: Request, res: Response) => { name: string } | null;
  userOf: (req: Request) => BrainNotesUser;
}

interface Entry {
  id: string;
  scope: BrainNoteScope;
  scope_id: string;
  kind: string;
  title: string;
  content: string;
  tags: string[];
  status: string;
  version: number;
  source_entry_id: string | null;
  updated_at: string;
}

interface Context {
  cpProjectId: string;
  teamId: string | null;
  agents: Array<{ id: string; name: string; role: string }>;
  ownerVisible: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const toRecord = (entry: Entry): BrainNoteRecord => ({
  id: entry.id,
  scope: entry.scope,
  scopeId: entry.scope_id,
  kind: entry.kind,
  title: entry.title,
  content: entry.content,
  tags: entry.tags,
  status: entry.status,
  version: entry.version,
  sourceEntryId: entry.source_entry_id,
  updatedAt: entry.updated_at,
});

function fail(res: Response, error: unknown): void {
  const status = (error as { status?: number }).status;
  if (status && [400, 403, 404, 409, 422].includes(status)) {
    res.status(status).json({ error: error instanceof Error ? error.message : 'request rejected' });
    return;
  }
  res.status(502).json({ error: 'control plane unreachable' });
}

/** Whether an entry belongs to a scope this user may reach through this project. */
function reachable(context: Context, entry: Entry): boolean {
  if (entry.scope === 'owner') return context.ownerVisible;
  if (entry.scope === 'project') return entry.scope_id === context.cpProjectId;
  if (entry.scope === 'team') return entry.scope_id === context.teamId;
  return context.agents.some((agent) => agent.id === entry.scope_id);
}

function scopeId(context: Context, scope: unknown, agentId: unknown): string | undefined | null {
  if (scope === 'owner') return context.ownerVisible ? undefined : null;
  if (scope === 'project') return context.cpProjectId;
  if (scope === 'team') return context.teamId;
  if (scope === 'agent') return context.agents.find((agent) => agent.id === agentId)?.id ?? null;
  return null;
}

export function mountBrainNotes(router: Router, deps: BrainNotesDeps): void {
  const { gateway } = deps;

  async function resolve(req: Request, res: Response): Promise<Context | null> {
    const project = deps.project(req, res);
    if (!project) return null;
    if (!gateway.configured()) {
      res.status(501).json({ error: 'control plane not configured' });
      return null;
    }
    const cpProjectId = await gateway.projectId(project.name);
    if (!cpProjectId) {
      res.status(404).json({ error: 'This project is not on the control plane yet. Open its team once to create it.' });
      return null;
    }
    const team = await gateway.team(cpProjectId);
    return {
      cpProjectId,
      teamId: team?.teamId || null,
      agents: team?.agents ?? [],
      ownerVisible: deps.userOf(req).role === 'owner',
    };
  }

  async function reachableEntry(context: Context, id: unknown, res: Response): Promise<Entry | null> {
    if (typeof id !== 'string' || !UUID.test(id)) {
      res.status(404).json({ error: 'Note not found' });
      return null;
    }
    const entry = await gateway.brain<Entry>(`/${id}`);
    if (!reachable(context, entry)) {
      res.status(404).json({ error: 'Note not found' });
      return null;
    }
    return entry;
  }

  router.get('/projects/:projectId/brain-notes', deps.read, async (req, res) => {
    try {
      const context = await resolve(req as Request, res);
      if (!context) return;
      const targets: Array<[BrainNoteScope, string | undefined]> = [];
      if (context.ownerVisible) targets.push(['owner', undefined]);
      targets.push(['project', context.cpProjectId]);
      if (context.teamId) targets.push(['team', context.teamId]);
      for (const agent of context.agents) targets.push(['agent', agent.id]);

      const results = await Promise.allSettled(
        targets.map(([scope, id]) => {
          const query = new URLSearchParams({ scope, ...(id ? { scope_id: id } : {}) });
          return gateway.brain<Entry[]>(`?${query.toString()}`);
        }),
      );
      const view: BrainNotesView = {
        teamId: context.teamId,
        agents: context.agents,
        ownerVisible: context.ownerVisible,
        notes: results.flatMap((result) =>
          result.status === 'fulfilled' ? result.value.filter((entry) => entry.status !== 'archived').map(toRecord) : [],
        ),
        unavailable: [...new Set(targets.filter((_, index) => results[index]!.status === 'rejected').map(([scope]) => scope))],
      };
      res.json(view);
    } catch (error) {
      fail(res, error);
    }
  });

  router.post('/projects/:projectId/brain-notes', deps.write, async (req, res) => {
    try {
      const context = await resolve(req as Request, res);
      if (!context) return;
      const body = (req.body ?? {}) as Record<string, unknown>;
      const id = scopeId(context, body.scope, body.agentId);
      if (id === null) {
        res.status(403).json({ error: 'You cannot write to that Brain from this project.' });
        return;
      }
      const kind = typeof body.kind === 'string' && (BRAIN_NOTE_KINDS as readonly string[]).includes(body.kind) ? body.kind : 'context';
      const created = await gateway.brain<Entry>('', 'POST', {
        scope: body.scope,
        ...(id ? { scope_id: id } : {}),
        kind,
        title: body.title,
        content: body.content,
        tags: Array.isArray(body.tags) ? body.tags : [],
      });
      res.status(201).json({ note: toRecord(created) });
    } catch (error) {
      fail(res, error);
    }
  });

  router.patch('/projects/:projectId/brain-notes/:entryId', deps.write, async (req, res) => {
    try {
      const context = await resolve(req as Request, res);
      if (!context) return;
      const entry = await reachableEntry(context, req.params.entryId, res);
      if (!entry) return;
      const { title, content, tags, status } = (req.body ?? {}) as Record<string, unknown>;
      const updated = await gateway.brain<Entry>(`/${entry.id}`, 'PATCH', { title, content, tags, status });
      res.json({ note: toRecord(updated) });
    } catch (error) {
      fail(res, error);
    }
  });

  router.post('/projects/:projectId/brain-notes/:entryId/promote', deps.write, async (req, res) => {
    try {
      const context = await resolve(req as Request, res);
      if (!context) return;
      const entry = await reachableEntry(context, req.params.entryId, res);
      if (!entry) return;
      const { targetScope, agentId } = (req.body ?? {}) as Record<string, unknown>;
      const target = scopeId(context, targetScope, agentId);
      if (target === null) {
        res.status(403).json({ error: 'You cannot copy into that Brain from this project.' });
        return;
      }
      const promoted = await gateway.brain<Entry>(`/${entry.id}/promote`, 'POST', {
        target_scope: targetScope,
        ...(targetScope === 'team' || targetScope === 'agent' ? { target_id: target } : {}),
      });
      res.status(201).json({ note: toRecord(promoted) });
    } catch (error) {
      fail(res, error);
    }
  });
}
