// The agent market: the catalog a project team is built from.
import type { RequestHandler, Router } from 'express';
import type { CatalogAgent, CatalogEntry } from '../shared/agentCatalog';
import { paramStr } from './routerHelpers';

export interface AgentMarketDeps {
  catalog: () => CatalogAgent[];
  read: RequestHandler;
}

const entry = ({ instructions: _instructions, ...rest }: CatalogAgent): CatalogEntry => rest;

export function mountAgentMarket(router: Router, deps: AgentMarketDeps): void {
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
}
