import { Router, type NextFunction, type Response } from 'express';

import type { Permission } from '../shared/commandCenter';
import { type AuthedRequest as AuthedReq } from './routerHelpers';
import {
  listSwarmBoards,
  readSwarmBoard,
  SwarmBoardCorrupt,
  SwarmBoardNotFound,
  swarmRoot,
} from './swarmBoard';

export interface SwarmBoardDeps {
  requirePerm: (
    perm: Permission,
    resourceType: string,
  ) => (req: AuthedReq, res: Response, next: NextFunction) => void;
}

/**
 * The panel's two reads. There is no write: a board is what a run wrote, and the engine owns it.
 *
 * `GET /swarm/boards` lists the swarms on this machine, newest first.
 * `GET /swarm/boards/:id` is one board: roster, posts, mention graph, channels, plan.
 */
export function createSwarmBoardRouter(deps: SwarmBoardDeps): Router {
  const router = Router();
  const requireRead = deps.requirePerm('read', 'swarm');

  router.get('/swarm/boards', requireRead, (_req: AuthedReq, res: Response) => {
    const root = swarmRoot();
    res.json({ root, boards: listSwarmBoards(root) });
  });

  router.get('/swarm/boards/:id', requireRead, (req: AuthedReq, res: Response) => {
    try {
      res.json({ board: readSwarmBoard(swarmRoot(), String(req.params.id)) });
    } catch (error) {
      if (error instanceof SwarmBoardNotFound) {
        res.status(404).json({ error: error.message });
        return;
      }
      if (error instanceof SwarmBoardCorrupt) {
        res.status(422).json({ error: error.message });
        return;
      }
      throw error;
    }
  });

  return router;
}
