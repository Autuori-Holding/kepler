import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { Router, type NextFunction, type Response } from 'express';
import type { Permission, Repository } from '../../shared/commandCenter';
import type { CommandCenterStore } from '../store';
import { type AuthedRequest as AuthedReq, str, strArr as strArray } from '../routerHelpers';
import { realtimeBus } from '../realtimeBus';
import { runStreamingBrainTurn, type BrainStreamAttachment } from '../brain/llmStream';
import { streamOrchestratorTurn } from '../brain/orchestratorStream';
import { isUsingEphemeralEncryptionKey, redactSecrets } from '../security';
import { getMcpStdioPoolStats } from '../integrations/mcpStdio';
import { parseAgentFromKeplerYaml, serializeAgentToKeplerYaml } from '../../shared/agentYaml';
import {
  applyDiffWithCheckpoint,
  cloneRepositoryIntoWorkspace,
  createIsolatedWorktree,
  getDefaultClonesRoot,
  getIsolatedWorktreeDiff,
  listGitWorktrees,
  mergeIsolatedWorktree,
  removeIsolatedWorktree,
  restoreCheckpointToDisk,
} from './worktreeManager';
import { collectWorkspaceFiles, resolveConfinedRepoPath, searchWorkspaceCodebase } from './workspaceFs';
import { webPtyManager } from './webPtyManager';
import {
  getChromeDevToolsMcpStatus,
  inspectLiveBrowserUrl,
  recordBrowserVerifierSubagent,
} from './browserVerifier';

const execFileAsync = promisify(execFile);

export interface WebParityDeps {
  store: CommandCenterStore;
  requirePerm: (perm: Permission, resourceType: string) => (req: AuthedReq, res: Response, next: NextFunction) => void;
  allowHostWorkspace: boolean;
}

export { resolveConfinedRepoPath, searchWorkspaceCodebase };

export interface WorkspaceCodeIntelDefinition {
  path: string;
  line: number;
  column: number;
  kind: 'function' | 'class' | 'interface' | 'type' | 'const' | 'symbol';
  signature: string;
}

export interface WorkspaceCodeIntelResult {
  symbol: string;
  definitions: WorkspaceCodeIntelDefinition[];
  hover: {
    symbol: string;
    signature: string;
    documentation?: string;
    definedIn: string;
    line: number;
  } | null;
  suggestions: string[];
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractSymbolAtPosition(content: string, lineIndex: number, columnIndex: number): string {
  const lines = content.split('\n');
  const line = lines[lineIndex] ?? '';
  if (!line) return '';
  const col = Math.max(0, Math.min(columnIndex, line.length));
  let start = col;
  let end = col;
  while (start > 0 && /[\w$]/.test(line[start - 1])) start--;
  while (end < line.length && /[\w$]/.test(line[end])) end++;
  return line.slice(start, end);
}

export function queryWorkspaceCodeIntel(
  repoRoot: string,
  opts: { filePath?: string; line?: number; column?: number; symbol?: string; contentOverride?: string },
): WorkspaceCodeIntelResult {
  let symbol = (opts.symbol ?? '').trim().replace(/[^\w$]/g, '').slice(0, 80);
  let activeContent = opts.contentOverride;

  if (!symbol && opts.filePath) {
    const safeFile = resolveConfinedRepoPath(repoRoot, opts.filePath);
    if (safeFile && existsSync(safeFile) && statSync(safeFile).isFile()) {
      activeContent = activeContent ?? readFileSync(safeFile, 'utf8');
      symbol = extractSymbolAtPosition(activeContent, opts.line ?? 0, opts.column ?? 0);
    }
  }

  if (!symbol) {
    return { symbol: '', definitions: [], hover: null, suggestions: [] };
  }

  const escaped = escapeRegexLiteral(symbol);
  const patterns: Array<{ kind: WorkspaceCodeIntelDefinition['kind']; regex: RegExp }> = [
    { kind: 'function', regex: new RegExp(`^\\s*(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?function\\s+${escaped}\\b`) },
    { kind: 'class', regex: new RegExp(`^\\s*(?:export\\s+)?(?:default\\s+)?(?:abstract\\s+)?class\\s+${escaped}\\b`) },
    { kind: 'interface', regex: new RegExp(`^\\s*(?:export\\s+)?interface\\s+${escaped}\\b`) },
    { kind: 'type', regex: new RegExp(`^\\s*(?:export\\s+)?type\\s+${escaped}\\b`) },
    { kind: 'const', regex: new RegExp(`^\\s*(?:export\\s+)?(?:const|let|var|enum)\\s+${escaped}\\b`) },
    { kind: 'function', regex: new RegExp(`^\\s*(?:async\\s+)?def\\s+${escaped}\\b`) },
    { kind: 'function', regex: new RegExp(`^\\s*(?:pub\\s+)?(?:async\\s+)?fn\\s+${escaped}\\b`) },
    { kind: 'symbol', regex: new RegExp(`^\\s*(?:pub\\s+)?(?:struct|enum|trait)\\s+${escaped}\\b`) },
  ];

  const definitions: WorkspaceCodeIntelDefinition[] = [];
  let bestHover: WorkspaceCodeIntelResult['hover'] = null;
  const suggestionSet = new Set<string>();
  const prefixLower = symbol.toLowerCase();

  const candidateFiles = collectWorkspaceFiles(repoRoot, {
    maxDepth: 5,
    maxFiles: Number.POSITIVE_INFINITY,
  });

  for (const entry of candidateFiles) {
    if (definitions.length >= 20) break;
    if (entry.size > 250_000 || !/\.(?:[cm]?[jt]sx?|py|rs|go)$/i.test(entry.path)) continue;
    const full = resolveConfinedRepoPath(repoRoot, entry.path);
    if (!full) continue;
    try {
      const content = readFileSync(full, 'utf8');
      const rel = entry.path;
      const lines = content.split('\n');

      if (content.includes(symbol)) {
        for (let i = 0; i < lines.length && definitions.length < 20; i++) {
          const lineText = lines[i];
          for (const p of patterns) {
            if (p.regex.test(lineText)) {
              const col = Math.max(0, lineText.indexOf(symbol));
              const signature = lineText.trim().slice(0, 180);
              definitions.push({
                path: rel,
                line: i + 1,
                column: col + 1,
                kind: p.kind,
                signature,
              });
              if (!bestHover) {
                // Collect up to 4 preceding comment lines as JSDoc / docstring hover context
                const docLines: string[] = [];
                for (let k = i - 1; k >= Math.max(0, i - 6); k--) {
                  const prev = lines[k].trim();
                  if (prev.startsWith('//') || prev.startsWith('*') || prev.startsWith('/**') || prev.startsWith('#')) {
                    docLines.unshift(prev.replace(/^\/\*\*?|\*\/$|\*\s?|\/\/\s?|#\s?/g, '').trim());
                  } else if (prev === '') {
                    if (docLines.length > 0) break;
                  } else {
                    break;
                  }
                }
                bestHover = {
                  symbol,
                  signature,
                  documentation: docLines.filter(Boolean).join(' ').slice(0, 320) || undefined,
                  definedIn: rel,
                  line: i + 1,
                };
              }
              break;
            }
          }
        }
      }

      // Collect exported symbol suggestions sharing prefix
      if (suggestionSet.size < 20 && prefixLower.length >= 2) {
        const exportMatches = content.matchAll(
          /export\s+(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|const|enum)\s+([A-Za-z_$][\w$]*)/g,
        );
        for (const m of exportMatches) {
          const candidate = m[1];
          if (candidate && candidate !== symbol && candidate.toLowerCase().startsWith(prefixLower)) {
            suggestionSet.add(candidate);
            if (suggestionSet.size >= 20) break;
          }
        }
      }
    } catch {
      // Ignore unreadable file
    }
  }

  // Prioritize definitions inside the active file first
  if (opts.filePath) {
    definitions.sort((a, b) => {
      const aLocal = a.path === opts.filePath ? 0 : 1;
      const bLocal = b.path === opts.filePath ? 0 : 1;
      return aLocal - bLocal;
    });
  }

  return {
    symbol,
    definitions,
    hover: bestHover,
    suggestions: Array.from(suggestionSet).slice(0, 16),
  };
}

// Strict allowlist of safe read/test/build commands for Web Terminal fallback (no shell interpolation)
const SAFE_WEB_COMMANDS: Record<string, { bin: string; args: string[]; label: string }> = {
  'git status': { bin: 'git', args: ['status', '--short', '--branch'], label: 'git status' },
  'git log': { bin: 'git', args: ['log', '-n', '12', '--oneline'], label: 'git log' },
  'git diff --stat': { bin: 'git', args: ['diff', '--stat'], label: 'git diff --stat' },
  'git branch': { bin: 'git', args: ['branch', '-a'], label: 'git branch' },
  'node -v': { bin: 'node', args: ['-v'], label: 'node -v' },
  'npm run lint': { bin: 'npm', args: ['run', 'lint'], label: 'npm run lint' },
  'npm run build': { bin: 'npm', args: ['run', 'build'], label: 'npm run build' },
  'ls': { bin: 'ls', args: ['-la'], label: 'ls -la' },
  'pwd': { bin: 'pwd', args: [], label: 'pwd' },
};

export function createWebParityRouter(deps: WebParityDeps): Router {
  const { store, requirePerm, allowHostWorkspace } = deps;
  const router = Router();
  const requireRead = requirePerm('read', 'workspace');
  const requireConversationWrite = requirePerm('docs:write', 'conversation');

  // 1. Live Server-Sent Events (SSE) Real-Time Event Stream
  router.get('/events/stream', requireRead, (req: AuthedReq, res: Response) => {
    const user = req.autcirUser!;
    realtimeBus.subscribe(user.id, res);
  });

  // 2. Storage, Security Vault, MCP Pool & Realtime Health Stats (SQLite WAL telemetry)
  router.get('/storage/stats', requireRead, (_req: AuthedReq, res: Response) => {
    res.json({
      storage: store.getStorageStats(),
      realtime: { connectedClients: realtimeBus.getConnectedCount() },
      llm: {
        geminiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
        configuredModelRoutes: store.getState().modelRoutes.filter((r) => r.enabled && r.configured).length,
      },
      vaultKeyMode: isUsingEphemeralEncryptionKey() ? 'ephemeral' : 'persistent',
      mcpStdioPool: getMcpStdioPoolStats(),
      hostWorkspaceEnabled: allowHostWorkspace,
    });
  });

  // 3. Real Streaming LLM Central Brain Endpoint (SSE)
  router.post('/brain/stream', requireRead, async (req: AuthedReq, res: Response) => {
    const user = req.autcirUser!;
    const prompt = str(req.body?.prompt, 8000);
    if (!prompt) {
      res.status(400).json({ error: 'Prompt is required.' });
      return;
    }
    const sessionId = str(req.body?.sessionId, 80) || `stream-${randomUUID().slice(0, 8)}`;
    const attachments: BrainStreamAttachment[] = Array.isArray(req.body?.attachments)
      ? (req.body.attachments as Array<Record<string, unknown>>)
          .slice(0, 4)
          .map((a) => ({
            name: str(a.name, 120) || 'attachment',
            mimeType: str(a.mimeType, 80) || 'text/plain',
            dataBase64: typeof a.dataBase64 === 'string' ? a.dataBase64.slice(0, 4_000_000) : '',
            sizeBytes: typeof a.sizeBytes === 'number' ? a.sizeBytes : 0,
          }))
          .filter((a) => Boolean(a.dataBase64))
      : [];

    const input = {
      sessionId,
      prompt,
      projectId: str(req.body?.projectId, 80) || undefined,
      repositoryId: str(req.body?.repositoryId, 80) || undefined,
      verticalId: str(req.body?.verticalId, 80) || undefined,
      agentId: str(req.body?.agentId, 80) || undefined,
      cliId: str(req.body?.cliId, 60) || undefined,
      modelId: str(req.body?.modelId, 120) || undefined,
      effort: str(req.body?.effort, 10) || undefined,
      routeId: str(req.body?.routeId, 80) || undefined,
      activeSkillSlugs: Array.isArray(req.body?.activeSkillSlugs) ? strArray(req.body.activeSkillSlugs, 30, 80) : undefined,
      activeMcpIds: Array.isArray(req.body?.activeMcpIds) ? strArray(req.body.activeMcpIds, 20, 80) : undefined,
      activePluginIds: Array.isArray(req.body?.activePluginIds) ? strArray(req.body.activePluginIds, 20, 80) : undefined,
      includeBestPractices: req.body?.includeBestPractices !== false,
      mode: req.body?.mode === 'execute' ? ('execute' as const) : ('plan' as const),
      swarmReview: Boolean(req.body?.swarmReview),
      swarmMode: Boolean(req.body?.swarmMode),
      attachments,
    };
    // With a control plane configured the thread is the Orchestrator's, not the local BFF's: the
    // composer's "Main Agent" resolves to that agent and its plan is validated by the Rust side.
    // Without one, `streamOrchestratorTurn` answers false before touching the response.
    const owned = await streamOrchestratorTurn(store, res, input, user.email);
    if (owned) return;
    await runStreamingBrainTurn(store, res, input, user.email);
  });

  // 4. List, Search, Rename, Pin, Fork, Delete persisted Antigravity sessions & checkpoints
  router.get('/brain/stream/sessions', requireRead, (_req: AuthedReq, res: Response) => {
    res.json({ sessions: store.sqlite.listBrainSessionIds(60) });
  });

  router.get('/brain/stream/search', requireRead, (req: AuthedReq, res: Response) => {
    const q = str(req.query.q, 200);
    res.json({ query: q, sessions: store.sqlite.searchBrainConversations(q, 30) });
  });

  router.get('/brain/stream/sessions/:sessionId/turns', requireRead, (req: AuthedReq, res: Response) => {
    const sessionId = str(req.params.sessionId, 80);
    if (!sessionId) {
      res.status(400).json({ error: 'Invalid sessionId' });
      return;
    }
    res.json({
      turns: store.sqlite.listBrainTurns(sessionId),
      checkpoints: store.sqlite.listCheckpoints(sessionId),
      telemetry: store.sqlite.getSessionTelemetry(sessionId),
    });
  });

  router.post(
    '/brain/stream/artifacts/hunk-status',
    requirePerm('runs:manage', 'workspace_file'),
    (req: AuthedReq, res: Response) => {
      const hunkId = str(req.body?.hunkId, 80);
      const rawStatus = str(req.body?.status, 20);
      if (!hunkId || (rawStatus !== 'pending' && rawStatus !== 'accepted' && rawStatus !== 'rejected')) {
        res.status(400).json({ error: 'Valid hunkId and status (pending | accepted | rejected) are required.' });
        return;
      }
      const updated = store.sqlite.updateArtifactHunkStatus({
        sessionId: str(req.body?.sessionId, 80) || undefined,
        turnId: str(req.body?.turnId, 80) || undefined,
        artifactId: str(req.body?.artifactId, 80) || undefined,
        hunkId,
        status: rawStatus,
        checkpointId: str(req.body?.checkpointId, 80) || undefined,
      });
      res.json({ ok: true, updated, hunkId, status: rawStatus });
    },
  );

  router.patch('/brain/stream/sessions/:sessionId', requireConversationWrite, (req: AuthedReq, res: Response) => {
    const sessionId = str(req.params.sessionId, 80);
    if (!sessionId) {
      res.status(400).json({ error: 'Invalid sessionId' });
      return;
    }
    const patch: { title?: string; pinned?: boolean; archived?: boolean } = {};
    if (typeof req.body?.title === 'string') patch.title = req.body.title.trim().slice(0, 120);
    if (typeof req.body?.pinned === 'boolean') patch.pinned = req.body.pinned;
    if (typeof req.body?.archived === 'boolean') patch.archived = req.body.archived;
    store.sqlite.upsertConversationMeta(sessionId, patch);
    const bs = store.getState().brainSessions.find((s) => s.id === sessionId);
    if (bs && patch.title) {
      bs.title = patch.title;
      store.save();
    }
    realtimeBus.publish('brain:updated', sessionId);
    res.json({ ok: true, sessionId, ...patch });
  });

  router.delete('/brain/stream/sessions/:sessionId', requireConversationWrite, (req: AuthedReq, res: Response) => {
    const sessionId = str(req.params.sessionId, 80);
    if (!sessionId) {
      res.status(400).json({ error: 'Invalid sessionId' });
      return;
    }
    store.sqlite.deleteConversation(sessionId);
    const state = store.getState();
    const idx = state.brainSessions.findIndex((s) => s.id === sessionId);
    if (idx !== -1) {
      state.brainSessions.splice(idx, 1);
      store.save();
    }
    realtimeBus.publish('brain:updated', sessionId);
    res.json({ ok: true, deletedSessionId: sessionId });
  });

  router.post('/brain/stream/sessions/:sessionId/fork', requireConversationWrite, (req: AuthedReq, res: Response) => {
    const sourceSessionId = str(req.params.sessionId, 80);
    if (!sourceSessionId) {
      res.status(400).json({ error: 'Invalid sessionId' });
      return;
    }
    const newSessionId = `stream-${randomUUID().slice(0, 8)}`;
    const title = str(req.body?.title, 120) || 'Forked conversation';
    const copied = store.sqlite.forkConversation(sourceSessionId, newSessionId, title);
    realtimeBus.publish('brain:updated', newSessionId);
    res.status(201).json({ ok: true, sessionId: newSessionId, title, copiedTurns: copied });
  });

  router.get('/brain/stream/sessions/:sessionId/checkpoints', requireRead, (req: AuthedReq, res: Response) => {
    const sessionId = str(req.params.sessionId, 80);
    if (!sessionId) {
      res.status(400).json({ error: 'Invalid sessionId' });
      return;
    }
    res.json({ checkpoints: store.sqlite.listCheckpoints(sessionId) });
  });

  router.post(
    '/brain/stream/checkpoints/:checkpointId/restore',
    requirePerm('runs:manage', 'workspace_file'),
    (req: AuthedReq, res: Response) => {
      if (!allowHostWorkspace) {
        res.status(403).json({ error: 'Host workspace rewind disabled.' });
        return;
      }
      const user = req.autcirUser!;
      const checkpointId = str(req.params.checkpointId, 80);
      const cp = store.sqlite.getCheckpoint(checkpointId);
      if (!cp) {
        res.status(404).json({ error: 'Checkpoint not found.' });
        return;
      }
      const found = getProjectRepoRoot(str(req.body?.projectId, 80) || cp.projectId || undefined);
      if (!found) {
        res.status(409).json({ error: 'Attach a local checkout before restoring checkpoints.' });
        return;
      }
      const result = restoreCheckpointToDisk({
        sqlite: store.sqlite,
        repoRoot: found.root,
        checkpointId,
        truncateThread: Boolean(req.body?.truncateThread),
      });
      if (!result.ok) {
        res.status(result.status).json({ error: result.error });
        return;
      }
      store.appendAudit({
        actorUserId: user.id,
        actorEmail: user.email,
        actorRole: user.role,
        action: 'workspace:checkpoint_restore',
        resourceType: 'workspace_file',
        resourceId: checkpointId,
        outcome: 'success',
        details: `Rewound ${result.restoredFiles.join(', ')} (truncated ${result.truncatedTurns} turns)`,
      });
      realtimeBus.publish('workspace:updated', checkpointId);
      realtimeBus.publish('brain:updated', cp.sessionId);
      res.json({
        ok: true,
        restoredFiles: result.restoredFiles,
        truncatedTurns: result.truncatedTurns,
        checkpoint: result.checkpoint,
      });
    },
  );

  // 5. 1-Click Attach Current Local Workspace Checkout to Active Project (fixes 409 Herdr blocker!)
  router.post(
    '/workspace/attach-current',
    requirePerm('projects:write', 'repository'),
    (req: AuthedReq, res: Response) => {
      if (!allowHostWorkspace) {
        res.status(403).json({ error: 'Host workspace attach is available on local Kepler server.' });
        return;
      }
      const user = req.autcirUser!;
      const state = store.getState();
      const projectId = str(req.body?.projectId, 80) || state.projects[0]?.id;
      const project = state.projects.find((p) => p.id === projectId);
      if (!project) {
        res.status(404).json({ error: 'Create or select a project before attaching a local checkout.' });
        return;
      }

      const requestedPath = str(req.body?.localPath, 500);
      const targetDir = requestedPath ? resolve(requestedPath) : resolve(process.cwd());
      if (!existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
        res.status(400).json({ error: `Local directory does not exist: ${targetDir}` });
        return;
      }

      let defaultBranch = 'main';
      try {
        defaultBranch =
          execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
            cwd: targetDir,
            encoding: 'utf8',
            timeout: 2000,
          }).trim() || 'main';
      } catch {
        // Non-git workspace directory is fine
      }

      const folderName = basename(targetDir).replace(/[^a-zA-Z0-9._-]/g, '-') || 'workspace';
      const fullName = `local/${folderName}`;
      const existing = state.repositories.find(
        (r) => r.projectId === project.id && (r.localPath === targetDir || r.fullName === fullName),
      );
      if (existing) {
        existing.localPath = targetDir;
        existing.defaultBranch = defaultBranch;
        existing.syncStatus = 'synced';
        existing.lastSyncedAt = new Date().toISOString();
        store.save();
        res.json({ repository: existing, attached: true });
        return;
      }

      const now = new Date().toISOString();
      const repo: Repository = {
        id: `repo-${randomUUID().slice(0, 8)}`,
        projectId: project.id,
        provider: 'local',
        owner: 'local',
        name: folderName,
        fullName,
        defaultBranch,
        visibility: 'private',
        url: `file://${targetDir}`,
        localPath: targetDir,
        syncStatus: 'synced',
        lastSyncedAt: now,
        snapshot: null,
        createdAt: now,
        updatedAt: now,
      };
      state.repositories.unshift(repo);
      store.appendAudit({
        actorUserId: user.id,
        actorEmail: user.email,
        actorRole: user.role,
        action: 'repository:attach_local',
        resourceType: 'repository',
        resourceId: repo.id,
        outcome: 'success',
        details: `Attached local workspace ${repo.fullName} (${targetDir}) to project ${project.name}`,
      });
      res.status(201).json({ repository: repo, attached: true });
    },
  );

  // Helper to resolve project's attached local repo root
  function getProjectRepoRoot(projectId?: string, repositoryId?: string): { root: string; repo: Repository } | null {
    const state = store.getState();
    const repo = repositoryId
      ? state.repositories.find((r) => r.id === repositoryId && r.localPath)
      : state.repositories.find((r) => (!projectId || r.projectId === projectId) && r.localPath) ??
        state.repositories.find((r) => r.localPath);
    if (!repo?.localPath || !existsSync(resolve(repo.localPath))) return null;
    return { root: resolve(repo.localPath), repo };
  }

  // 6. Web-Parity File Explorer (strictly path-confined inside attached local checkout)
  router.get('/workspace/files', requireRead, (req: AuthedReq, res: Response) => {
    if (!allowHostWorkspace) {
      res.status(403).json({ error: 'Host workspace access disabled.' });
      return;
    }
    const found = getProjectRepoRoot(str(req.query.projectId, 80) || undefined, str(req.query.repositoryId, 80) || undefined);
    if (!found) {
      res.json({ attached: false, files: [] });
      return;
    }
    const files = collectWorkspaceFiles(found.root, { maxDepth: 4, maxFiles: 250 });
    res.json({ attached: true, repoFullName: found.repo.fullName, files });
  });

  // 7. Web-Parity File Reader (strictly path-confined)
  router.get('/workspace/file', requireRead, (req: AuthedReq, res: Response) => {
    if (!allowHostWorkspace) {
      res.status(403).json({ error: 'Host workspace access disabled.' });
      return;
    }
    const relPath = str(req.query.path, 400);
    if (!relPath || relPath.includes('.env')) {
      res.status(400).json({ error: 'Invalid file path.' });
      return;
    }
    const found = getProjectRepoRoot(str(req.query.projectId, 80) || undefined, str(req.query.repositoryId, 80) || undefined);
    if (!found) {
      res.status(409).json({ error: 'No local checkout attached to this project.' });
      return;
    }
    const safeTarget = resolveConfinedRepoPath(found.root, relPath);
    if (!safeTarget || !existsSync(safeTarget) || !statSync(safeTarget).isFile()) {
      res.status(404).json({ error: 'File not found inside attached workspace.' });
      return;
    }
    const content = readFileSync(safeTarget, 'utf8').slice(0, 120_000);
    res.json({ path: relPath, content });
  });

  // 7B. Web-Parity File Save (strictly path-confined, rejects .env, audited)
  router.put(
    '/workspace/file',
    requirePerm('runs:manage', 'workspace_file'),
    (req: AuthedReq, res: Response) => {
      if (!allowHostWorkspace) {
        res.status(403).json({ error: 'Host workspace edits disabled.' });
        return;
      }
      const user = req.autcirUser!;
      const relPath = str(req.body?.path, 400);
      const content = typeof req.body?.content === 'string' ? req.body.content : null;
      if (!relPath || relPath.includes('.env') || content === null) {
        res.status(400).json({ error: 'Valid relative file path and content are required.' });
        return;
      }
      if (Buffer.byteLength(content, 'utf8') > 512 * 1024) {
        res.status(413).json({ error: 'File exceeds maximum Web Editor size (512 KB).' });
        return;
      }
      const found = getProjectRepoRoot(str(req.body?.projectId, 80) || undefined, str(req.body?.repositoryId, 80) || undefined);
      if (!found) {
        res.status(409).json({ error: 'Attach a local checkout before saving files.' });
        return;
      }
      const safeTarget = resolveConfinedRepoPath(found.root, relPath);
      if (!safeTarget) {
        res.status(400).json({ error: 'Target path escaped attached workspace boundary.' });
        return;
      }
      writeFileSync(safeTarget, content, 'utf8');
      store.appendAudit({
        actorUserId: user.id,
        actorEmail: user.email,
        actorRole: user.role,
        action: 'workspace:save_file',
        resourceType: 'workspace_file',
        resourceId: relPath,
        outcome: 'success',
        details: `Saved ${relPath} (${Buffer.byteLength(content, 'utf8')} bytes) in ${found.repo.fullName}`,
      });
      realtimeBus.publish('workspace:updated', relPath);
      res.json({ ok: true, path: relPath, bytes: Buffer.byteLength(content, 'utf8') });
    },
  );

  // 7C. Web-Parity Codebase Search (strictly path-confined)
  router.get('/workspace/search', requireRead, (req: AuthedReq, res: Response) => {
    if (!allowHostWorkspace) {
      res.status(403).json({ error: 'Host workspace access disabled.' });
      return;
    }
    const q = str(req.query.q, 240);
    if (!q) {
      res.json({ matches: [] });
      return;
    }
    const found = getProjectRepoRoot(str(req.query.projectId, 80) || undefined, str(req.query.repositoryId, 80) || undefined);
    if (!found) {
      res.status(409).json({ error: 'Attach a local checkout before searching files.' });
      return;
    }
    const matches = searchWorkspaceCodebase(found.root, q, 40);
    res.json({ query: q, matches });
  });

  // 7D. Web-Parity Code Intelligence (Go-to-Definition, Hover Signature, Symbol Suggestions — strictly path-confined)
  router.post('/workspace/code-intel', requireRead, (req: AuthedReq, res: Response) => {
    if (!allowHostWorkspace) {
      res.status(403).json({ error: 'Host workspace access disabled.' });
      return;
    }
    const found = getProjectRepoRoot(str(req.body?.projectId, 80) || undefined, str(req.body?.repositoryId, 80) || undefined);
    const repoRoot = found?.root ?? resolve(process.cwd());
    const filePath = str(req.body?.filePath, 400) || undefined;
    if (filePath && !resolveConfinedRepoPath(repoRoot, filePath)) {
      res.status(400).json({ error: 'File path escaped workspace boundary.' });
      return;
    }
    const line = typeof req.body?.line === 'number' && Number.isFinite(req.body.line) ? Math.max(0, Math.floor(req.body.line)) : 0;
    const column = typeof req.body?.column === 'number' && Number.isFinite(req.body.column) ? Math.max(0, Math.floor(req.body.column)) : 0;
    const symbol = str(req.body?.symbol, 80) || undefined;
    const contentOverride = typeof req.body?.content === 'string' ? req.body.content.slice(0, 150_000) : undefined;

    const result = queryWorkspaceCodeIntel(repoRoot, { filePath, line, column, symbol, contentOverride });
    res.json(result);
  });

  // 8. Apply Accepted Diff Hunk with Automatic Time-Travel Checkpoint (path-confined + audited)
  router.post(
    '/workspace/file/apply-diff',
    requirePerm('runs:manage', 'workspace_file'),
    (req: AuthedReq, res: Response) => {
      if (!allowHostWorkspace) {
        res.status(403).json({ error: 'Host workspace edits disabled.' });
        return;
      }
      const user = req.autcirUser!;
      const relPath = str(req.body?.filePath, 400);
      const before = typeof req.body?.before === 'string' ? req.body.before : '';
      const after = typeof req.body?.after === 'string' ? req.body.after : '';
      const projectId = str(req.body?.projectId, 80) || undefined;
      const found = getProjectRepoRoot(projectId, str(req.body?.repositoryId, 80) || undefined);
      if (!found) {
        res.status(409).json({ error: 'Attach a local checkout before applying diff hunks.' });
        return;
      }
      const result = applyDiffWithCheckpoint({
        sqlite: store.sqlite,
        repoRoot: found.root,
        filePath: relPath,
        before,
        after,
        sessionId: str(req.body?.sessionId, 80) || undefined,
        turnId: str(req.body?.turnId, 80) || undefined,
        projectId: projectId ?? found.repo.projectId,
      });
      if (!result.ok) {
        res.status(result.status).json({ error: result.error });
        return;
      }
      const hunkId = str(req.body?.hunkId, 80);
      const sessionId = str(req.body?.sessionId, 80) || undefined;
      const turnId = str(req.body?.turnId, 80) || undefined;
      const artifactId = str(req.body?.artifactId, 80) || undefined;
      if (hunkId) {
        store.sqlite.updateArtifactHunkStatus({
          sessionId,
          turnId,
          artifactId,
          hunkId,
          status: 'accepted',
          checkpointId: result.checkpointId,
        });
      }
      store.appendAudit({
        actorUserId: user.id,
        actorEmail: user.email,
        actorRole: user.role,
        action: 'workspace:apply_diff',
        resourceType: 'workspace_file',
        resourceId: relPath,
        outcome: 'success',
        details: `Applied diff hunk to ${relPath} (checkpoint ${result.checkpointId})`,
      });
      realtimeBus.publish('workspace:updated', relPath);
      res.json({ ok: true, filePath: result.filePath, checkpointId: result.checkpointId });
    },
  );

  // 8B. Isolated Git Worktrees for Parallel Multi-Agent Execution
  router.get('/workspace/worktrees', requireRead, (req: AuthedReq, res: Response) => {
    if (!allowHostWorkspace) {
      res.status(403).json({ error: 'Host workspace access disabled.' });
      return;
    }
    const found = getProjectRepoRoot(str(req.query.projectId, 80) || undefined);
    if (!found) {
      res.json({ attached: false, worktrees: [] });
      return;
    }
    res.json({ attached: true, repoFullName: found.repo.fullName, worktrees: listGitWorktrees(found.root) });
  });

  router.post(
    '/workspace/worktrees',
    requirePerm('runs:manage', 'workspace_file'),
    (req: AuthedReq, res: Response) => {
      if (!allowHostWorkspace) {
        res.status(403).json({ error: 'Host workspace edits disabled.' });
        return;
      }
      const user = req.autcirUser!;
      const branch = str(req.body?.branch, 80);
      const found = getProjectRepoRoot(str(req.body?.projectId, 80) || undefined);
      if (!found) {
        res.status(409).json({ error: 'Attach a local git checkout before creating isolated worktrees.' });
        return;
      }
      const created = createIsolatedWorktree(found.root, branch);
      if (!created.ok) {
        res.status(400).json({ error: created.error });
        return;
      }
      store.appendAudit({
        actorUserId: user.id,
        actorEmail: user.email,
        actorRole: user.role,
        action: 'workspace:worktree_create',
        resourceType: 'repository',
        resourceId: found.repo.id,
        outcome: 'success',
        details: `Created isolated git worktree on branch ${created.worktree.branch}`,
      });
      realtimeBus.publish('workspace:updated', found.repo.id);
      res.status(201).json({ ok: true, worktree: created.worktree });
    },
  );

  router.delete(
    '/workspace/worktrees',
    requirePerm('runs:manage', 'workspace_file'),
    (req: AuthedReq, res: Response) => {
      if (!allowHostWorkspace) {
        res.status(403).json({ error: 'Host workspace edits disabled.' });
        return;
      }
      const worktreePath = str(req.body?.path ?? req.query.path, 400);
      const found = getProjectRepoRoot(str(req.body?.projectId ?? req.query.projectId, 80) || undefined);
      if (!found || !worktreePath) {
        res.status(400).json({ error: 'Valid project checkout and worktree path are required.' });
        return;
      }
      const removed = removeIsolatedWorktree(found.root, worktreePath);
      if (!removed.ok) {
        res.status(400).json({ error: removed.error });
        return;
      }
      realtimeBus.publish('workspace:updated', found.repo.id);
      res.json({ ok: true });
    },
  );

  router.get('/workspace/worktrees/diff', requireRead, (req: AuthedReq, res: Response) => {
    if (!allowHostWorkspace) {
      res.status(403).json({ error: 'Host workspace access disabled.' });
      return;
    }
    const worktreePath = str(req.query.path, 400);
    const found = getProjectRepoRoot(str(req.query.projectId, 80) || undefined);
    if (!found || !worktreePath) {
      res.status(400).json({ error: 'Valid project checkout and worktree path are required.' });
      return;
    }
    const diffRes = getIsolatedWorktreeDiff(found.root, worktreePath);
    if (!diffRes.ok) {
      res.status(400).json({ error: diffRes.error });
      return;
    }
    res.json(diffRes);
  });

  router.post(
    '/workspace/worktrees/merge',
    requirePerm('runs:manage', 'workspace_file'),
    (req: AuthedReq, res: Response) => {
      if (!allowHostWorkspace) {
        res.status(403).json({ error: 'Host workspace edits disabled.' });
        return;
      }
      const user = req.autcirUser!;
      const worktreePath = str(req.body?.path, 400);
      const commitMessage = str(req.body?.commitMessage, 120) || undefined;
      const found = getProjectRepoRoot(str(req.body?.projectId, 80) || undefined);
      if (!found || !worktreePath) {
        res.status(400).json({ error: 'Valid project checkout and worktree path are required.' });
        return;
      }
      const merged = mergeIsolatedWorktree(found.root, worktreePath, commitMessage);
      if (!merged.ok) {
        res.status(409).json({ error: merged.error });
        return;
      }
      store.appendAudit({
        actorUserId: user.id,
        actorEmail: user.email,
        actorRole: user.role,
        action: 'workspace:worktree_merge',
        resourceType: 'repository',
        resourceId: found.repo.id,
        outcome: 'success',
        details: `Merged isolated worktree branch ${merged.mergedBranch} into ${merged.mainBranch}`,
      });
      realtimeBus.publish('workspace:updated', found.repo.id);
      res.json(merged);
    },
  );

  // 8C. 1-Click Safe HTTPS GitHub/GitLab Clone & Attach to Workspace Project
  router.post(
    '/workspace/clone-github',
    requirePerm('projects:write', 'repository'),
    async (req: AuthedReq, res: Response) => {
      if (!allowHostWorkspace) {
        res.status(403).json({ error: 'Host workspace cloning disabled.' });
        return;
      }
      const user = req.autcirUser!;
      const repoUrl = str(req.body?.url, 300);
      const state = store.getState();
      const projectId = str(req.body?.projectId, 80) || state.projects[0]?.id;
      const project = state.projects.find((p) => p.id === projectId);
      if (!project) {
        res.status(404).json({ error: 'Create or select a workspace project first.' });
        return;
      }
      const cloned = await cloneRepositoryIntoWorkspace(getDefaultClonesRoot(), repoUrl);
      if (!cloned.ok) {
        res.status(400).json({ error: cloned.error });
        return;
      }
      const now = new Date().toISOString();
      let repo = state.repositories.find(
        (r) => r.projectId === project.id && (r.fullName === cloned.fullName || r.localPath === cloned.localPath),
      );
      if (repo) {
        repo.localPath = cloned.localPath;
        repo.defaultBranch = cloned.defaultBranch;
        repo.syncStatus = 'synced';
        repo.lastSyncedAt = now;
        repo.updatedAt = now;
      } else {
        repo = {
          id: `repo-${randomUUID().slice(0, 8)}`,
          projectId: project.id,
          provider: 'github',
          owner: cloned.owner,
          name: cloned.repoName,
          fullName: cloned.fullName,
          defaultBranch: cloned.defaultBranch,
          visibility: 'public',
          url: `https://github.com/${cloned.fullName}`,
          localPath: cloned.localPath,
          syncStatus: 'synced',
          lastSyncedAt: now,
          snapshot: null,
          createdAt: now,
          updatedAt: now,
        };
        state.repositories.unshift(repo);
      }
      store.appendAudit({
        actorUserId: user.id,
        actorEmail: user.email,
        actorRole: user.role,
        action: 'repository:clone_github',
        resourceType: 'repository',
        resourceId: repo.id,
        outcome: 'success',
        details: `Cloned ${cloned.fullName} into workspace project ${project.name}`,
      });
      realtimeBus.publish('workspace:updated', repo.id);
      res.status(201).json({ ok: true, repository: repo });
    },
  );

  // 8D. Real Live Interactive Web Terminal (PTY / SSE Stream)
  router.get('/workspace/pty/sessions', requireRead, (req: AuthedReq, res: Response) => {
    res.json({ sessions: webPtyManager.listSessions(req.autcirUser!.id) });
  });

  router.post(
    '/workspace/pty/sessions',
    requirePerm('runs:manage', 'workspace_shell'),
    (req: AuthedReq, res: Response) => {
      if (!allowHostWorkspace) {
        res.status(403).json({ error: 'Host workspace terminal disabled.' });
        return;
      }
      const found = getProjectRepoRoot(str(req.body?.projectId, 80) || undefined);
      const cwd = found?.root ?? resolve(process.cwd());
      const cols = typeof req.body?.cols === 'number' ? req.body.cols : 100;
      const rows = typeof req.body?.rows === 'number' ? req.body.rows : 24;
      const created = webPtyManager.createSession(cwd, cols, rows, req.autcirUser!.id);
      if (!created.ok) {
        res.status(400).json({ error: created.error });
        return;
      }
      res.status(201).json({ ok: true, session: created.session });
    },
  );

  router.get('/workspace/pty/sessions/:id/stream', requireRead, (req: AuthedReq, res: Response) => {
    const id = str(req.params.id, 60);
    if (!webPtyManager.subscribeSse(id, res, req.autcirUser!.id)) {
      res.status(404).json({ error: 'Terminal session not found.' });
    }
  });

  router.post(
    '/workspace/pty/sessions/:id/input',
    requirePerm('runs:manage', 'workspace_shell'),
    (req: AuthedReq, res: Response) => {
      const id = str(req.params.id, 60);
      const data = typeof req.body?.data === 'string' ? req.body.data : '';
      if (!webPtyManager.writeInput(id, data, req.autcirUser!.id)) {
        res.status(404).json({ error: 'Terminal session is closed or not found.' });
        return;
      }
      res.json({ ok: true });
    },
  );

  router.post(
    '/workspace/pty/sessions/:id/resize',
    requirePerm('runs:manage', 'workspace_shell'),
    (req: AuthedReq, res: Response) => {
      const id = str(req.params.id, 60);
      const cols = typeof req.body?.cols === 'number' ? req.body.cols : 100;
      const rows = typeof req.body?.rows === 'number' ? req.body.rows : 24;
      webPtyManager.resize(id, cols, rows, req.autcirUser!.id);
      res.json({ ok: true });
    },
  );

  router.delete(
    '/workspace/pty/sessions/:id',
    requirePerm('runs:manage', 'workspace_shell'),
    (req: AuthedReq, res: Response) => {
      const id = str(req.params.id, 60);
      webPtyManager.closeSession(id, req.autcirUser!.id);
      res.json({ ok: true });
    },
  );

  // 9. Real Git Status & Unified Diff (Web + Electron parity, no shell interpolation)
  router.get('/workspace/git-diff', requireRead, (req: AuthedReq, res: Response) => {
    if (!allowHostWorkspace) {
      res.status(403).json({ error: 'Host workspace access disabled.' });
      return;
    }
    const found = getProjectRepoRoot(str(req.query.projectId, 80) || undefined, str(req.query.repositoryId, 80) || undefined);
    if (!found) {
      res.json({ attached: false, branch: 'unattached', status: '', diff: '' });
      return;
    }
    try {
      const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: found.root,
        encoding: 'utf8',
        timeout: 2500,
      }).trim();
      const status = execFileSync('git', ['status', '--short'], {
        cwd: found.root,
        encoding: 'utf8',
        timeout: 2500,
      }).trim();
      const diff = execFileSync('git', ['diff', '--unified=3'], {
        cwd: found.root,
        encoding: 'utf8',
        timeout: 3500,
      }).slice(0, 60_000);
      res.json({ attached: true, repoFullName: found.repo.fullName, branch, status, diff });
    } catch (err) {
      res.json({
        attached: true,
        repoFullName: found.repo.fullName,
        branch: 'local',
        status: '',
        diff: '',
        note: err instanceof Error ? err.message : 'Directory is not a git repository',
      });
    }
  });

  // 10. Safe Web Terminal Command Runner (strict allowlist, zero shell interpolation)
  router.post(
    '/workspace/shell/exec',
    requirePerm('runs:manage', 'workspace_shell'),
    async (req: AuthedReq, res: Response) => {
      if (!allowHostWorkspace) {
        res.status(403).json({ error: 'Host workspace shell disabled.' });
        return;
      }
      const cmdKey = str(req.body?.command, 80).toLowerCase();
      const spec = SAFE_WEB_COMMANDS[cmdKey];
      if (!spec) {
        res.status(400).json({
          error: `Unsupported web command "${cmdKey}". Allowed: ${Object.keys(SAFE_WEB_COMMANDS).join(', ')}`,
          allowedCommands: Object.keys(SAFE_WEB_COMMANDS),
        });
        return;
      }
      const found = getProjectRepoRoot(str(req.body?.projectId, 80) || undefined);
      const cwd = found?.root ?? resolve(process.cwd());
      const started = Date.now();
      try {
        const { stdout, stderr } = await execFileAsync(spec.bin, spec.args, {
          cwd,
          timeout: 20_000,
          maxBuffer: 512 * 1024,
        });
        res.json({
          ok: true,
          command: spec.label,
          cwd: basename(cwd),
          durationMs: Date.now() - started,
          stdout: redactSecrets(stdout),
          stderr: redactSecrets(stderr),
        });
      } catch (err) {
        const e = err as { stdout?: string; stderr?: string; message?: string; code?: number };
        res.json({
          ok: false,
          command: spec.label,
          cwd: basename(cwd),
          durationMs: Date.now() - started,
          stdout: redactSecrets(e.stdout ?? ''),
          stderr: redactSecrets(e.stderr ?? e.message ?? 'Command failed'),
          exitCode: typeof e.code === 'number' ? e.code : 1,
        });
      }
    },
  );

  // 11. Full Custom Agent CRUD (Update + Delete + Per-Agent Skills & MCP Assignment)
  router.patch(
    '/agents/:id',
    requirePerm('runs:manage', 'agent'),
    (req: AuthedReq, res: Response) => {
      const user = req.autcirUser!;
      const state = store.getState();
      const agent = state.agents.find((a) => a.id === str(req.params.id, 80));
      if (!agent) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }
      if (req.body?.name !== undefined) {
        const name = str(req.body.name, 100);
        if (name.length >= 2) agent.name = name;
      }
      if (req.body?.model !== undefined) {
        const model = str(req.body.model, 120);
        if (model) agent.model = model;
      }
      if (req.body?.systemPrompt !== undefined) {
        agent.systemPrompt = str(req.body.systemPrompt, 4000);
      }
      if (Array.isArray(req.body?.assignedVerticalIds)) {
        agent.assignedVerticalIds = strArray(req.body.assignedVerticalIds, 20, 60);
      }
      if (Array.isArray(req.body?.assignedSkillSlugs)) {
        agent.assignedSkillSlugs = strArray(req.body.assignedSkillSlugs, 40, 80);
      }
      if (Array.isArray(req.body?.assignedMcpServerIds)) {
        agent.assignedMcpServerIds = strArray(req.body.assignedMcpServerIds, 20, 80);
      }
      if (Array.isArray(req.body?.assignedPluginIds)) {
        agent.assignedPluginIds = strArray(req.body.assignedPluginIds, 20, 80);
      }
      if (Array.isArray(req.body?.capabilities)) {
        agent.capabilities = strArray(req.body.capabilities, 20, 80);
      }
      if (Array.isArray(req.body?.supportedTools)) {
        agent.supportedTools = strArray(req.body.supportedTools, 30, 80);
      }
      if (Array.isArray(req.body?.projectPermissions)) {
        agent.projectPermissions = strArray(req.body.projectPermissions, 30, 80);
      }
      if (req.body?.preferredCliId !== undefined) {
        agent.preferredCliId = str(req.body.preferredCliId, 60) || undefined;
      }
      if (typeof req.body?.maxConcurrentRuns === 'number' && Number.isFinite(req.body.maxConcurrentRuns)) {
        agent.maxConcurrentRuns = Math.max(1, Math.min(20, Math.round(req.body.maxConcurrentRuns)));
      }
      if (typeof req.body?.maxCostPerRunUsd === 'number' && Number.isFinite(req.body.maxCostPerRunUsd)) {
        agent.maxCostPerRunUsd = Math.max(0.25, Math.min(200, Number(req.body.maxCostPerRunUsd.toFixed(2))));
      }
      store.save();
      store.appendAudit({
        actorUserId: user.id,
        actorEmail: user.email,
        actorRole: user.role,
        action: 'agent:update',
        resourceType: 'agent',
        resourceId: agent.id,
        outcome: 'success',
        details: `Updated agent "${agent.name}" (skills: ${agent.assignedSkillSlugs?.length ?? 0}, mcp: ${agent.assignedMcpServerIds?.length ?? 0})`,
      });
      realtimeBus.publish('agent:updated', agent.id);
      res.json({ agent });
    },
  );

  router.delete(
    '/agents/:id',
    requirePerm('runs:manage', 'agent'),
    (req: AuthedReq, res: Response) => {
      const user = req.autcirUser!;
      const state = store.getState();
      const idx = state.agents.findIndex((a) => a.id === str(req.params.id, 80));
      if (idx === -1) {
        res.status(404).json({ error: 'Agent not found' });
        return;
      }
      const [removed] = state.agents.splice(idx, 1);
      store.appendAudit({
        actorUserId: user.id,
        actorEmail: user.email,
        actorRole: user.role,
        action: 'agent:delete',
        resourceType: 'agent',
        resourceId: removed.id,
        outcome: 'success',
        details: `Deleted agent "${removed.name}"`,
      });
      realtimeBus.publish('agent:updated', removed.id);
      res.json({ ok: true, deletedId: removed.id });
    },
  );

  // 11B. Portable Open-Source Agent Personas (kepler.yaml Export / Import)
  router.get('/agents/:id/export-yaml', requireRead, (req: AuthedReq, res: Response) => {
    const state = store.getState();
    const agent = state.agents.find((a) => a.id === str(req.params.id, 80));
    if (!agent) {
      res.status(404).json({ error: 'Agent not found.' });
      return;
    }
    const yaml = serializeAgentToKeplerYaml(agent, state.verticals);
    const filename = `${agent.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'agent'}.kepler.yaml`;
    res.json({ filename, yaml });
  });

  router.post(
    '/agents/import-yaml',
    requirePerm('runs:manage', 'agent'),
    (req: AuthedReq, res: Response) => {
      const user = req.autcirUser!;
      const yamlText = typeof req.body?.yaml === 'string' ? req.body.yaml : '';
      const parsed = parseAgentFromKeplerYaml(yamlText);
      if (!parsed.ok) {
        res.status(400).json({ error: parsed.error });
        return;
      }
      const state = store.getState();
      const verticalIds = parsed.agent.assignedVerticalCodes
        .map((code) => state.verticals.find((v) => v.code === code || v.id === code)?.id)
        .filter((id): id is string => Boolean(id));
      const now = new Date().toISOString();
      const created = {
        id: `agent-${randomUUID().slice(0, 8)}`,
        name: parsed.agent.name,
        type: parsed.agent.type,
        provider: 'herdr' as const,
        adapterStatus: 'connected' as const,
        model: parsed.agent.model,
        capabilities: parsed.agent.capabilities,
        supportedTools: parsed.agent.supportedTools,
        assignedVerticalIds: verticalIds,
        assignedSkillSlugs: parsed.agent.assignedSkillSlugs,
        assignedMcpServerIds: parsed.agent.assignedMcpServerIds,
        systemPrompt: parsed.agent.systemPrompt,
        projectPermissions: state.projects.map((p) => p.id),
        repositoryPermissions: state.repositories.map((r) => r.id),
        availability: 'available' as const,
        usage: {
          totalTokens: 0,
          totalInputTokens: 0,
          totalOutputTokens: 0,
        },
        status: 'idle' as const,
        totalCostUsd: 0,
        totalRuns: 0,
        createdAt: now,
        updatedAt: now,
      };
      state.agents.unshift(created);
      store.appendAudit({
        actorUserId: user.id,
        actorEmail: user.email,
        actorRole: user.role,
        action: 'agent:import_yaml',
        resourceType: 'agent',
        resourceId: created.id,
        outcome: 'success',
        details: `Imported kepler.yaml persona "${created.name}" (${created.type})`,
      });
      realtimeBus.publish('agent:updated', created.id);
      res.status(201).json({ agent: created });
    },
  );

  // 12. Delete Custom Vertical (non-core only)
  router.delete(
    '/verticals/:id',
    requirePerm('governance:write', 'vertical'),
    (req: AuthedReq, res: Response) => {
      const user = req.autcirUser!;
      const state = store.getState();
      const idx = state.verticals.findIndex((v) => v.id === str(req.params.id, 80));
      if (idx === -1) {
        res.status(404).json({ error: 'Vertical not found' });
        return;
      }
      const target = state.verticals[idx];
      if (target.isCore) {
        res.status(409).json({ error: 'Core engineering verticals cannot be deleted; pause or edit them instead.' });
        return;
      }
      state.verticals.splice(idx, 1);
      delete state.verticalCliBindings[target.id];
      store.appendAudit({
        actorUserId: user.id,
        actorEmail: user.email,
        actorRole: user.role,
        action: 'vertical:delete',
        resourceType: 'vertical',
        resourceId: target.id,
        outcome: 'success',
        details: `Deleted custom vertical ${target.code} ${target.name}`,
      });
      res.json({ ok: true, deletedId: target.id });
    },
  );

  // 13. Active IDE Store Plugin Actions inside the Workspace Editor (strict allowlist + path confinement)
  router.post(
    '/workspace/plugin-action',
    requirePerm('runs:manage', 'workspace_file'),
    async (req: AuthedReq, res: Response) => {
      if (!allowHostWorkspace) {
        res.status(403).json({ error: 'Workspace plugin actions are available on local Kepler server.' });
        return;
      }
      const user = req.autcirUser!;
      const action = str(req.body?.action, 48);
      const allowedActions = new Set([
        'typecheck_workspace',
        'run_file_tests',
        'lint_file',
        'git_blame_file',
        'security_scan_file',
      ]);
      if (!allowedActions.has(action)) {
        res.status(400).json({ error: `Unsupported plugin action "${action}".` });
        return;
      }

      const state = store.getState();
      const enabledPlugins = state.installedPlugins.filter((p) => p.enabled);
      const findPlugin = (slugs: string[], categories: string[]) =>
        enabledPlugins.find((p) => slugs.includes(p.slug) || categories.includes(p.category));

      const projectId = str(req.body?.projectId, 80) || undefined;
      const found = getProjectRepoRoot(projectId);
      const repoRoot = found?.root ?? resolve(process.cwd());
      const relFilePath = str(req.body?.filePath, 400);
      const confinedFile = relFilePath ? resolveConfinedRepoPath(repoRoot, relFilePath) : null;
      if (relFilePath && !confinedFile) {
        res.status(400).json({ error: 'Invalid or out-of-workspace filePath.' });
        return;
      }

      const started = Date.now();
      let pluginName = 'IDE Plugin';
      let ok = true;
      let output = '';
      const findings: Array<{ line: number; severity: 'high' | 'medium' | 'info'; rule: string; message: string }> = [];

      try {
        if (action === 'typecheck_workspace') {
          const plugin = findPlugin(['typescript-strict-lsp'], ['language']);
          if (!plugin) {
            res.status(409).json({ error: 'Enable the TypeScript Strict LSP plugin in IDE Store first.' });
            return;
          }
          pluginName = plugin.name;
          try {
            const { stdout, stderr } = await execFileAsync('npx', ['tsc', '--noEmit'], {
              cwd: repoRoot,
              timeout: 25_000,
              maxBuffer: 2 * 1024 * 1024,
            });
            output = redactSecrets((stdout || stderr || 'TypeScript check passed with 0 errors.').trim());
          } catch (err) {
            const e = err as { stdout?: string; stderr?: string; message?: string };
            ok = false;
            output = redactSecrets(`${e.stdout ?? ''}\n${e.stderr ?? e.message ?? ''}`.trim().slice(0, 6000));
          }
        } else if (action === 'run_file_tests') {
          const plugin = findPlugin(['vitest-runner-bridge'], ['testing']);
          if (!plugin) {
            res.status(409).json({ error: 'Enable the Vitest Runner Bridge plugin in IDE Store first.' });
            return;
          }
          pluginName = plugin.name;
          if (!confinedFile || !existsSync(confinedFile)) {
            res.status(400).json({ error: 'Open a test file (*.test.ts or *.spec.ts) to run file tests.' });
            return;
          }
          const isTestFile = /\.(test|spec)\.(ts|tsx|js|mjs)$/i.test(confinedFile);
          if (!isTestFile) {
            res.status(400).json({ error: 'Active file is not a *.test.* or *.spec.* test suite.' });
            return;
          }
          const relTarget = relative(repoRoot, confinedFile);
          const runnerArgs = relTarget.includes('src/renderer/') || relTarget.includes('phase11')
            ? ['vitest', 'run', relTarget]
            : ['tsx', '--test', relTarget];
          try {
            const { stdout, stderr } = await execFileAsync('npx', runnerArgs, {
              cwd: repoRoot,
              timeout: 25_000,
              maxBuffer: 2 * 1024 * 1024,
            });
            output = redactSecrets(`${stdout}\n${stderr}`.trim().slice(0, 6000));
          } catch (err) {
            const e = err as { stdout?: string; stderr?: string; message?: string };
            ok = false;
            output = redactSecrets(`${e.stdout ?? ''}\n${e.stderr ?? e.message ?? ''}`.trim().slice(0, 6000));
          }
        } else if (action === 'lint_file') {
          const plugin = findPlugin(['eslint-autofix-guard'], ['lint']);
          if (!plugin) {
            res.status(409).json({ error: 'Enable the ESLint Guard plugin in IDE Store first.' });
            return;
          }
          pluginName = plugin.name;
          if (!confinedFile || !existsSync(confinedFile)) {
            res.status(400).json({ error: 'Select a workspace file to lint.' });
            return;
          }
          const content = readFileSync(confinedFile, 'utf8');
          const lines = content.split('\n');
          lines.forEach((line, idx) => {
            if (/\bconsole\.log\(/.test(line)) {
              findings.push({ line: idx + 1, severity: 'info', rule: 'no-console', message: 'Unexpected console.log statement.' });
            }
            if (/\bany\b/.test(line) && /:\s*any\b|as\s+any\b/.test(line)) {
              findings.push({ line: idx + 1, severity: 'medium', rule: 'no-explicit-any', message: 'Avoid explicit `any` type.' });
            }
            if (/TODO|FIXME/.test(line)) {
              findings.push({ line: idx + 1, severity: 'info', rule: 'no-warning-comments', message: 'Pending TODO/FIXME marker.' });
            }
          });
          output =
            findings.length === 0
              ? `Lint clean for ${relative(repoRoot, confinedFile)} (0 diagnostics).`
              : findings.map((f) => `L${f.line} [${f.severity}] ${f.rule}: ${f.message}`).join('\n');
        } else if (action === 'git_blame_file') {
          const plugin = findPlugin(['gitlens-diff-inspector'], ['git']);
          if (!plugin) {
            res.status(409).json({ error: 'Enable the GitLens Diff Inspector plugin in IDE Store first.' });
            return;
          }
          pluginName = plugin.name;
          if (!confinedFile || !existsSync(confinedFile)) {
            res.status(400).json({ error: 'Select a workspace file to inspect git history.' });
            return;
          }
          const relTarget = relative(repoRoot, confinedFile);
          const { stdout: logOut } = await execFileAsync(
            'git',
            ['log', '-n', '8', '--pretty=format:%h %ad %an — %s', '--date=short', '--', relTarget],
            { cwd: repoRoot, timeout: 8000 },
          );
          const { stdout: statOut } = await execFileAsync('git', ['status', '--short', '--', relTarget], {
            cwd: repoRoot,
            timeout: 5000,
          });
          output = [
            `File: ${relTarget}`,
            `Status: ${statOut.trim() || 'clean'}`,
            'Recent Commits:',
            logOut.trim() || '(no commit history found)',
          ].join('\n');
        } else if (action === 'security_scan_file') {
          const plugin = findPlugin(['security-sast-scanner'], ['security']);
          if (!plugin) {
            res.status(409).json({ error: 'Enable the Security SAST Scanner plugin in IDE Store first.' });
            return;
          }
          pluginName = plugin.name;
          if (!confinedFile || !existsSync(confinedFile)) {
            res.status(400).json({ error: 'Select a workspace file to scan.' });
            return;
          }
          const content = readFileSync(confinedFile, 'utf8');
          const lines = content.split('\n');
          const rules: Array<{ regex: RegExp; severity: 'high' | 'medium'; rule: string; message: string }> = [
            { regex: /\beval\s*\(/, severity: 'high', rule: 'sast/no-eval', message: 'Dynamic eval() execution detected.' },
            { regex: /dangerouslySetInnerHTML/, severity: 'high', rule: 'sast/xss-html', message: 'Raw HTML injection via dangerouslySetInnerHTML.' },
            { regex: /shell\s*:\s*true/, severity: 'high', rule: 'sast/shell-injection', message: 'Child process spawned with shell: true.' },
            { regex: /\bexecSync\s*\(|\bexec\s*\(/, severity: 'medium', rule: 'sast/shell-exec', message: 'Prefer argv-based execFile/execFileSync over shell exec.' },
            { regex: /(?:api[_-]?key|secret|password|token)\s*[:=]\s*['"][A-Za-z0-9_\-]{16,}['"]/i, severity: 'high', rule: 'sast/hardcoded-secret', message: 'Potential hardcoded secret literal.' },
            { regex: /innerHTML\s*=/, severity: 'high', rule: 'sast/dom-xss', message: 'Direct innerHTML assignment.' },
          ];
          lines.forEach((line, idx) => {
            for (const rule of rules) {
              if (rule.regex.test(line)) {
                findings.push({ line: idx + 1, severity: rule.severity, rule: rule.rule, message: rule.message });
              }
            }
          });
          ok = !findings.some((f) => f.severity === 'high');
          output =
            findings.length === 0
              ? `SAST Scan PASSED for ${relative(repoRoot, confinedFile)} (0 security findings).`
              : findings.map((f) => `L${f.line} [${f.severity.toUpperCase()}] ${f.rule}: ${f.message}`).join('\n');
        }
      } catch (err) {
        ok = false;
        output = redactSecrets(err instanceof Error ? err.message : String(err));
      }

      store.appendAudit({
        actorUserId: user.id,
        actorEmail: user.email,
        actorRole: user.role,
        action: 'workspace:plugin_action',
        resourceType: 'workspace_file',
        resourceId: relFilePath || 'workspace',
        outcome: ok ? 'success' : 'error',
        details: `${pluginName} (${action}) -> ${findings.length} finding(s) in ${Date.now() - started}ms`,
      });

      res.json({
        ok,
        action,
        pluginName,
        filePath: relFilePath || undefined,
        findings,
        output,
        durationMs: Date.now() - started,
      });
    },
  );

  // ===========================================================================
  // 12. Live /browser Production Verifier & Chrome DevTools MCP Bridge
  // ===========================================================================

  router.get('/browser/chrome-mcp-status', requireRead, (_req: AuthedReq, res: Response) => {
    res.json({ chromeMcp: getChromeDevToolsMcpStatus(store) });
  });

  router.post('/browser/inspect', requireRead, async (req: AuthedReq, res: Response) => {
    const user = req.autcirUser!;
    const rawUrl = str(req.body?.url, 600);
    if (!rawUrl) {
      res.status(400).json({ error: 'Target URL is required.' });
      return;
    }
    const recordSubagent = req.body?.recordSubagent !== false;
    try {
      const inspection = await inspectLiveBrowserUrl(rawUrl, {
        allowLoopback: allowHostWorkspace,
        store,
      });
      const subagentSession = recordSubagent
        ? recordBrowserVerifierSubagent(store, inspection, user.email)
        : undefined;
      store.appendAudit({
        actorUserId: user.id,
        actorEmail: user.email,
        actorRole: user.role,
        action: 'browser:inspect',
        resourceType: 'browser_audit',
        resourceId: subagentSession?.id || inspection.finalUrl.slice(0, 64),
        outcome: inspection.ok ? 'success' : 'error',
        details: `Verified ${inspection.finalUrl} -> HTTP ${inspection.statusCode} (${inspection.latencyMs}ms, ${inspection.issues.length} issue(s))`,
      });
      res.json({
        ok: true,
        inspection,
        chromeMcp: getChromeDevToolsMcpStatus(store),
        subagentSessionId: subagentSession?.id,
      });
    } catch (err) {
      res.status(400).json({
        error: redactSecrets(err instanceof Error ? err.message : 'Live browser verification failed.'),
      });
    }
  });

  return router;
}
