// The agent market: the catalog, the proposal for a project and the team it becomes.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Request, RequestHandler, Response, Router } from 'express';
import type { CatalogAgent, CatalogEntry } from '../shared/agentCatalog';
import type { TeamMember } from '../shared/commandCenter';
import { suggestTeam } from './agentCatalog';
import { paramStr } from './routerHelpers';

/** A team one plan can use. */
const MAX_WORKERS = 20;

export interface AgentMarketDeps {
  catalog: () => CatalogAgent[];
  read: RequestHandler;
  write: RequestHandler;
  /** The project on the control plane with its current team, or `null` after answering. */
  project: (req: Request, res: Response) => Promise<{ cpProjectId: string; folders: string[]; members: TeamMember[] } | null>;
  register: (agent: CatalogAgent) => Promise<string>;
  saveTeam: (cpProjectId: string, members: TeamMember[], note: string) => Promise<{ status: number; body: unknown }>;
  listFiles?: (folder: string) => Promise<string[]>;
}

async function gitFiles(folder: string): Promise<string[]> {
  try {
    const { stdout } = await promisify(execFile)('git', ['-C', folder, 'ls-files', '-z'], { maxBuffer: 16 * 1024 * 1024, timeout: 10_000 });
    return stdout.split('\0').filter(Boolean);
  } catch {
    return [];
  }
}

const entry = ({ instructions: _instructions, ...rest }: CatalogAgent): CatalogEntry => rest;

export function mountAgentMarket(router: Router, deps: AgentMarketDeps): void {
  const listFiles = deps.listFiles ?? gitFiles;
  const failed = (res: Response, error: unknown) => {
    const status = (error as { status?: number }).status;
    res.status(status && status >= 400 && status < 500 ? status : 502).json({ error: error instanceof Error ? error.message : 'request failed' });
  };

  router.get('/agent-catalog', deps.read, (_req, res) => {
    res.json({ agents: deps.catalog().map(entry) });
  });

  router.get('/agent-catalog/:agentId', deps.read, (req, res) => {
    // Looked up by id in what was scanned: the client never names a path.
    const agent = deps.catalog().find((item) => item.id === paramStr(req.params.agentId));
    if (!agent) {
      res.status(404).json({ error: 'Agent not found' });
      return;
    }
    res.json({ agent });
  });

  router.get('/projects/:projectId/team-suggestion', deps.read, async (req, res) => {
    try {
      const project = await deps.project(req, res);
      if (!project) return;
      const paths = (await Promise.all(project.folders.map(listFiles))).flat();
      res.json({ ...suggestTeam(paths, deps.catalog()), filesRead: paths.length });
    } catch (error) {
      failed(res, error);
    }
  });

  router.post('/projects/:projectId/team-from-catalog', deps.write, async (req, res) => {
    const body = (req.body ?? {}) as { workers?: unknown; reviewer?: unknown };
    const catalog = new Map(deps.catalog().map((agent) => [agent.id, agent]));
    const workerIds = Array.isArray(body.workers) ? [...new Set(body.workers.filter((id): id is string => typeof id === 'string'))] : [];
    const reviewerId = typeof body.reviewer === 'string' ? body.reviewer : null;
    const chosen = workerIds.filter((id) => id !== reviewerId);
    if (chosen.length === 0 || chosen.length > MAX_WORKERS) {
      res.status(422).json({ error: `Choose between 1 and ${MAX_WORKERS} workers.` });
      return;
    }
    const unknown = [...chosen, ...(reviewerId ? [reviewerId] : [])].filter((id) => !catalog.has(id));
    if (unknown.length > 0) {
      res.status(422).json({ error: `Not in the catalog: ${unknown.join(', ')}` });
      return;
    }
    try {
      const project = await deps.project(req, res);
      if (!project) return;
      const coordinator = project.members.find((member) => member.role === 'coordinator');
      if (!coordinator) {
        res.status(409).json({ error: 'This project has no coordinator yet. Open its team once.' });
        return;
      }
      const members: TeamMember[] = [coordinator];
      for (const [id, role] of [...chosen.map((id) => [id, 'worker'] as const), ...(reviewerId ? [[reviewerId, 'reviewer'] as const] : [])]) {
        const agentId = await deps.register(catalog.get(id)!);
        members.push({ agent_id: agentId, role, vertical: id, budget_limit_cents: coordinator.budget_limit_cents });
      }
      const saved = await deps.saveTeam(project.cpProjectId, members, `Built from the agent market: ${chosen.length} workers`);
      res.status(saved.status).json(saved.body);
    } catch (error) {
      failed(res, error);
    }
  });
}
