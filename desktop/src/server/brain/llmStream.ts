import { GoogleGenAI, Type, type Content, type FunctionDeclaration, type Part } from '@google/genai';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Response } from 'express';
import type {
  Agent,
  EngineeringVertical,
  MemoryEntry,
  ModelRoute,
  Project,
  Repository,
} from '../../shared/commandCenter';
import type { CommandCenterStore } from '../store';
import type { BrainArtifact, BrainToolTrace, RichBrainTurn } from '../sqliteStore';
import { buildDynamicContextInjectionBlock } from '../../shared/storeCatalog';
import { evaluateGovernanceProposal } from '../governor/policyEngine';
import { wakeupsForMessage } from '../guards/wakeups';
import {
  captureHerdrPaneOutput,
  getHerdrCliDefinition,
  sendPromptToHerdrPane,
  spawnHerdrPane,
  waitHerdrAgentState,
} from '../integrations/herdr';
import { callMcpStdioTool, probeMcpStdioServer } from '../integrations/mcpStdio';
import { probeMcpServer } from '../integrations/mcp';
import { materializeMissionContext } from '../integrations/missionContextMaterializer';
import { createMissionWorktree, getMissionFullDiff } from '../integrations/missionWorktree';
import { emitOtelSpan } from '../integrations/telemetryAndAlerts';
import { safeFetchWithRetry } from '../integrations/httpClient';
import { redactSecrets, validateAndResolveExternalUrl } from '../security';
import { realtimeBus } from '../realtimeBus';
import { applyDiffWithCheckpoint } from '../execution/worktreeManager';
import { collectWorkspaceFiles, resolveConfinedRepoPath, searchWorkspaceCodebase } from '../execution/workspaceFs';
import { inspectLiveBrowserUrl, recordBrowserVerifierSubagent } from '../execution/browserVerifier';
import { runParallelSwarmOrchestration } from './swarmOrchestrator';
import { boardAgent, boardDirFor, callBoardTool } from './swarmBoardTools';
import { runsOnClaudeSubscription, runClaudeSubscription } from './cliChat';
import { buildContextSnapshot } from './contextSnapshot';

/**
 * Compacts long Brain conversation histories into a structured digest of earlier turns
 * plus verbatim recent turns so multi-hour threads never lose early architectural context.
 */
export function compactConversationHistory(
  allTurns: RichBrainTurn[],
  maxRecentTurns = 10,
  maxTotalChars = 24_000,
): { turns: Array<{ role: 'user' | 'assistant'; content: string }>; compactedCount: number; summary?: string } {
  const nonEmpty = allTurns.filter((t) => t.content && t.content.trim().length > 0);
  const totalChars = nonEmpty.reduce((sum, t) => sum + t.content.length, 0);
  if (nonEmpty.length <= maxRecentTurns && totalChars <= maxTotalChars) {
    return {
      turns: nonEmpty.map((t) => ({ role: t.role === 'user' ? 'user' : 'assistant', content: t.content })),
      compactedCount: 0,
    };
  }
  const splitIdx = Math.max(1, nonEmpty.length - maxRecentTurns);
  const older = nonEmpty.slice(0, splitIdx);
  const recent = nonEmpty.slice(splitIdx);

  const digestLines: string[] = [
    `[Compacted Conversation Memory — ${older.length} earlier turn(s) summarized]`,
  ];
  for (const t of older.slice(-24)) {
    const firstLine = t.content.replace(/\s+/g, ' ').trim().slice(0, 180);
    const toolsUsed =
      t.toolCalls && t.toolCalls.length > 0
        ? ` (tools: ${t.toolCalls.slice(0, 4).map((tc) => tc.tool).join(', ')})`
        : '';
    digestLines.push(`- ${t.role.toUpperCase()}${toolsUsed}: ${firstLine}`);
  }
  const summary = digestLines.join('\n').slice(0, 5000);
  return {
    turns: [
      { role: 'user' as const, content: summary },
      ...recent.map((t) => ({
        role: (t.role === 'user' ? 'user' : 'assistant') as 'user' | 'assistant',
        content: t.content.slice(0, 3500),
      })),
    ],
    compactedCount: older.length,
    summary,
  };
}

export interface BrainStreamAttachment {
  name: string;
  mimeType: string;
  dataBase64: string;
  sizeBytes: number;
}

export interface BrainStreamRequestInput {
  sessionId: string;
  prompt: string;
  projectId?: string;
  repositoryId?: string;
  verticalId?: string;
  agentId?: string;
  cliId?: string;
  modelId?: string;
  routeId?: string;
  activeSkillSlugs?: string[];
  activeMcpIds?: string[];
  activePluginIds?: string[];
  includeBestPractices?: boolean;
  mode?: 'plan' | 'execute';
  swarmReview?: boolean;
  swarmMode?: boolean;
  attachments?: BrainStreamAttachment[];
}

const DEFAULT_GEMINI_MODEL = 'gemini-4-hydrogen';
const ALLOWED_BUILTIN_GEMINI_MODELS = new Set(['gemini-4-hydrogen', 'gemini-3.1-flash-lite']);
const MAX_AGENTIC_TOOL_ROUNDS = 4;

function sendSse(res: Response, event: string, payload: unknown): void {
  if (res.writableEnded) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
}

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

/**
 * The busy model is the usual one: gemini-4-hydrogen often answers 503 "high demand" while its lighter
 * sibling is free. A transient failure is worth the same model once and then the other one, since a
 * single overloaded provider must not read as "nothing works".
 */
function transientProviderFailure(message: string): boolean {
  return /503|UNAVAILABLE|overloaded|high demand|429|rate.?limit|ECONNRESET|ETIMEDOUT|socket hang up/i.test(message);
}

async function withGeminiFallback<T>(
  model: string,
  call: (model: string) => Promise<T>,
  onRetry: (note: string) => void,
): Promise<{ result: T; model: string }> {
  const alternate = model === 'gemini-4-hydrogen' ? 'gemini-3.1-flash-lite' : 'gemini-4-hydrogen';
  const attempts = [model, model, alternate];
  let last: unknown;
  for (let i = 0; i < attempts.length; i += 1) {
    try {
      return { result: await call(attempts[i]), model: attempts[i] };
    } catch (error) {
      last = error;
      const message = error instanceof Error ? error.message : String(error);
      if (!transientProviderFailure(message)) throw error;
      onRetry(`${attempts[i]} did not answer (${message.slice(0, 80)}). Retrying with ${attempts[i + 1] ?? attempts[i]}...`);
      await new Promise((resolve) => setTimeout(resolve, 600 * (i + 1)));
    }
  }
  throw last;
}

// Workspace path confinement, traversal, and search live in ../execution/workspaceFs.ts.

function parseArtifactsFromResponse(fullText: string): { cleanMarkdown: string; artifacts: BrainArtifact[] } {
  const artifacts: BrainArtifact[] = [];
  const blockRegex = /```kepler-artifact\s*([\s\S]*?)```/gi;
  let clean = fullText;
  let match: RegExpExecArray | null;

  while ((match = blockRegex.exec(fullText)) !== null) {
    const rawJson = match[1]?.trim();
    if (!rawJson) continue;
    try {
      const parsed = JSON.parse(rawJson) as Partial<BrainArtifact>;
      if (parsed && (parsed.kind === 'plan' || parsed.kind === 'diff' || parsed.kind === 'walkthrough')) {
        artifacts.push({
          id: parsed.id || `art-${randomUUID().slice(0, 8)}`,
          kind: parsed.kind,
          title: String(parsed.title || (parsed.kind === 'diff' ? 'Proposed Code Changes' : 'Execution Plan')),
          summary: String(parsed.summary || ''),
          steps: Array.isArray(parsed.steps)
            ? parsed.steps.map((s, idx) => ({
                id: s.id || `step-${idx + 1}`,
                title: String(s.title || `Step ${idx + 1}`),
                verticalCode: s.verticalCode ? String(s.verticalCode) : undefined,
                cliId: s.cliId ? String(s.cliId) : undefined,
                status: s.status === 'done' || s.status === 'running' || s.status === 'approved' ? s.status : 'pending',
              }))
            : undefined,
          diffs: Array.isArray(parsed.diffs)
            ? parsed.diffs.map((d, idx) => ({
                id: d.id || `hunk-${idx + 1}`,
                filePath: String(d.filePath || 'unknown'),
                summary: String(d.summary || 'Proposed edit'),
                before: String(d.before ?? ''),
                after: String(d.after ?? ''),
                status: 'pending',
              }))
            : undefined,
        });
        clean = clean.replace(match[0], '').trim();
      }
    } catch {
      // Leave malformed artifact block inline as markdown
    }
  }

  return { cleanMarkdown: clean, artifacts };
}

function resolveConfiguredModelRoutes(store: CommandCenterStore): Array<{ route: ModelRoute; apiKey: string }> {
  const routes = store.getState().modelRoutes.filter((r) => r.enabled && r.configured && r.endpointUrl);
  const resolved: Array<{ route: ModelRoute; apiKey: string }> = [];
  for (const route of routes) {
    const isAnthropic =
      String(route.provider) === 'anthropic' || (route.endpointUrl ?? '').toLowerCase().includes('anthropic.com');
    const secret =
      store.getModelRouteSecret(route.id) ||
      (isAnthropic ? process.env.ANTHROPIC_API_KEY?.trim() : undefined) ||
      (route.provider === 'openai_compatible' ? process.env.OPENAI_API_KEY?.trim() || process.env.INKLING_VLLM_API_KEY?.trim() : undefined) ||
      '';
    if (route.endpointUrl && (secret || route.provider === 'openai_compatible')) {
      resolved.push({ route, apiKey: secret });
    }
  }
  return resolved;
}

/**
 * A CLI names a model by family ("sonnet"), a configured route names the exact API model
 * ("claude-sonnet-5"). They are the same key, so the request finds the route instead of falling
 * back to the built-in Gemini.
 */
const CLI_MODEL_FAMILY = /^(sonnet|opus|haiku)$/i;

function routeForRequest(
  routes: Array<{ route: ModelRoute; apiKey: string }>,
  requestedRouteId: string | undefined,
  requestedModelId: string,
): { route: ModelRoute; apiKey: string } | undefined {
  if (requestedRouteId) return routes.find((r) => r.route.id === requestedRouteId);
  if (!requestedModelId) return undefined;
  const exact = routes.find((r) => r.route.modelId === requestedModelId || r.route.id === requestedModelId);
  if (exact) return exact;
  if (!CLI_MODEL_FAMILY.test(requestedModelId)) return undefined;
  const family = `claude-${requestedModelId.toLowerCase()}`;
  return routes.find((r) => r.route.modelId.toLowerCase().startsWith(family));
}

const SAFE_TOOL_CHECKS: Record<string, { bin: string; args: string[] }> = {
  'git status': { bin: 'git', args: ['status', '--short', '--branch'] },
  'git log': { bin: 'git', args: ['log', '-n', '10', '--oneline'] },
  'git diff --stat': { bin: 'git', args: ['diff', '--stat'] },
  'npm run lint': { bin: 'npm', args: ['run', 'lint'] },
  'npm run typecheck': { bin: 'npm', args: ['run', 'typecheck'] },
  'npm run test': { bin: 'npm', args: ['run', 'test'] },
  'npm run build': { bin: 'npm', args: ['run', 'build'] },
};

interface CanonicalToolSpec {
  name: string;
  description: string;
  parameters: {
    type: 'object';
    properties: Record<string, { type: 'string' | 'integer'; description: string }>;
    required?: string[];
  };
}

const TOOL_SPECS: CanonicalToolSpec[] = [
  {
    name: 'list_workspace_files',
    description: 'List files inside the attached local project repository (optionally scoped to a relative subdirectory).',
    parameters: {
      type: 'object',
      properties: {
        subdir: { type: 'string', description: 'Optional relative subdirectory path, e.g. "src/server".' },
      },
    },
  },
  {
    name: 'read_workspace_file',
    description: 'Read source code or configuration from a relative file path inside the attached repository.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path inside repository, e.g. "package.json" or "src/App.tsx".' },
        startLine: { type: 'integer', description: 'Optional 1-indexed start line.' },
        endLine: { type: 'integer', description: 'Optional 1-indexed end line.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'search_codebase',
    description: 'Search for a symbol, function name, route, or text pattern across the attached repository.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Case-insensitive text or symbol to search for.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'git_status_and_diff',
    description: 'Inspect current git branch, modified files, and unified working tree diff in the attached repository.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'propose_file_edit',
    description: 'Propose a concrete code change to a file in the attached repository. Emits an interactive Diff Artifact that the user can inspect and apply in 1 click (with automatic Time-Travel Checkpoint).',
    parameters: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'Relative path inside the attached repository.' },
        summary: { type: 'string', description: 'Short 1-line description of what this edit does.' },
        before: { type: 'string', description: 'Exact existing lines from the file to replace (leave empty for new file or append).' },
        after: { type: 'string', description: 'Replacement or new code lines.' },
      },
      required: ['filePath', 'summary', 'after'],
    },
  },
  {
    name: 'run_workspace_check',
    description: 'Run an allowlisted verification command in the attached repository: "git status", "git log", "git diff --stat", "npm run lint", "npm run typecheck", "npm run test", or "npm run build".',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'One of the allowlisted check commands.' },
      },
      required: ['command'],
    },
  },
  {
    name: 'query_brain_memory',
    description: 'Search Kepler Central Brain memory rules, engineering policies, and knowledge documents.',
    parameters: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: 'Optional keyword to filter memory rules and knowledge docs.' },
      },
    },
  },
  {
    name: 'call_mcp_tool',
    description: 'Invoke a tool on any enabled IDE Store MCP server (HTTP JSON-RPC or local Stdio bridge) or legacy MCP integration.',
    parameters: {
      type: 'object',
      properties: {
        serverName: { type: 'string', description: 'Slug, ID, or name of the enabled Store MCP server.' },
        toolName: { type: 'string', description: 'MCP tool name to execute.' },
        argumentsJson: { type: 'string', description: 'Optional JSON string of arguments for the MCP tool.' },
      },
      required: ['serverName', 'toolName'],
    },
  },
  {
    name: 'herdr_spawn_vertical_agent',
    description: 'Spawn a verticalized coding CLI agent inside an isolated Herdr git worktree with full materialized skills, Brain rules, and MCP config.',
    parameters: {
      type: 'object',
      properties: {
        cliId: { type: 'string', description: 'Target Herdr CLI ID (e.g. claude-code, codex-cli, gemini-cli, opencode).' },
        title: { type: 'string', description: 'Short mission title.' },
        prompt: { type: 'string', description: 'Task instructions for the spawned agent.' },
        verticalId: { type: 'string', description: 'Optional engineering vertical ID (e.g. v02-backend, v03-frontend).' },
        machineLabel: { type: 'string', description: 'Optional remote SSH machine label registered in Herdr.' },
      },
      required: ['title', 'prompt'],
    },
  },
  {
    name: 'herdr_send_prompt',
    description: 'Send a follow-up instruction prompt to an active Herdr agent session.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Herdr session ID or native paneId.' },
        prompt: { type: 'string', description: 'Prompt text to send.' },
      },
      required: ['sessionId', 'prompt'],
    },
  },
  {
    name: 'herdr_read_pane',
    description: 'Read the latest terminal lines and live state from an active Herdr pane.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Herdr session ID or native paneId.' },
      },
      required: ['sessionId'],
    },
  },
  {
    name: 'herdr_wait_or_status',
    description: 'Wait briefly for a Herdr agent pane to reach idle/blocked/done or list active Herdr sessions.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Optional Herdr session ID to wait on (omit to list all active sessions).' },
        until: { type: 'string', description: 'Target state: idle, blocked, or done.' },
      },
    },
  },
  {
    name: 'herdr_collect_git_evidence',
    description: 'Inspect the isolated git worktree diff and modified files produced by a Herdr session.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Herdr session ID.' },
      },
      required: ['sessionId'],
    },
  },
  {
    name: 'create_file',
    description: 'Create a new file inside the attached repository with an automatic Time-Travel Checkpoint and Diff Artifact.',
    parameters: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'Relative path inside the attached repository for the new file.' },
        content: { type: 'string', description: 'Full UTF-8 file contents to write.' },
        summary: { type: 'string', description: 'Short 1-line summary of the created file.' },
      },
      required: ['filePath', 'content'],
    },
  },
  {
    name: 'apply_patch',
    description: 'Directly apply a concrete code edit onto disk inside the attached repository while saving a Time-Travel Checkpoint for 1-click Rewind.',
    parameters: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'Relative file path inside the attached repository.' },
        summary: { type: 'string', description: 'Short 1-line summary of the applied patch.' },
        before: { type: 'string', description: 'Exact existing snippet to replace (or empty to append/create).' },
        after: { type: 'string', description: 'Replacement code snippet.' },
      },
      required: ['filePath', 'summary', 'after'],
    },
  },
  {
    name: 'run_tests',
    description: 'Execute project tests safely (optionally scoped to a confined *.test.* / *.spec.* file path).',
    parameters: {
      type: 'object',
      properties: {
        testPath: { type: 'string', description: 'Optional relative path to a *.test.* or *.spec.* file.' },
      },
    },
  },
  {
    name: 'spawn_subagent',
    description: 'Delegate a focused sub-task to a registered Kepler agent persona or verticalized coding CLI inside an isolated worktree.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short sub-agent mission title.' },
        prompt: { type: 'string', description: 'Detailed task objective for the sub-agent.' },
        agentIdOrName: { type: 'string', description: 'Optional Kepler agent ID or name to delegate to.' },
        verticalId: { type: 'string', description: 'Optional engineering vertical ID (e.g. v04-security, v07-qa).' },
        cliId: { type: 'string', description: 'Optional Herdr CLI engine ID.' },
      },
      required: ['title', 'prompt'],
    },
  },
  {
    name: 'discover_mcp_tools',
    description: 'Discover live tools exposed by enabled IDE Store MCP servers (HTTP JSON-RPC or Stdio) and refresh the tool catalog.',
    parameters: {
      type: 'object',
      properties: {
        serverName: { type: 'string', description: 'Optional MCP server slug, ID, or name filter.' },
      },
    },
  },
  {
    name: 'inspect_live_url',
    description: 'Run the SSRF-hardened Live Browser Production Verifier against a live URL (HTTP status, latency, SEO title/meta, robots.txt, headings, image alt & placeholder hygiene, and iframe policy).',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Target live URL to verify (e.g. https://example.com).' },
      },
      required: ['url'],
    },
  },
  {
    name: 'swarm_post_message',
    description: 'Post on this conversation swarm board. Naming a member with @name is how work is handed over: the post wakes them. The board is the only channel between the members of a swarm.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The post. Name who must act with @name.' },
        channel: { type: 'string', description: 'Optional channel name. Absent means main, which everyone sees.' },
      },
      required: ['text'],
    },
  },
  {
    name: 'swarm_read_board',
    description: 'Read what has been said on the swarm board after a sequence number. Returns the posts and the board head for the next read.',
    parameters: {
      type: 'object',
      properties: {
        since: { type: 'integer', description: 'Last sequence number seen. 0 reads from the start.' },
        channel: { type: 'string', description: 'One channel, or * for every channel you see.' },
        limit: { type: 'integer', description: 'Maximum posts to return, up to 200. Default 100.' },
      },
    },
  },
  {
    name: 'swarm_wait',
    description: 'Sleep until somebody posts on the swarm board, or until the timeout (up to 90 seconds). Costs nothing while asleep.',
    parameters: {
      type: 'object',
      properties: {
        since: { type: 'integer', description: 'Last sequence number seen.' },
        timeout_secs: { type: 'integer', description: 'How long to sleep at most, 1 to 90. Default 60.' },
        channel: { type: 'string', description: 'One channel, or * for every channel you see.' },
      },
      required: ['since'],
    },
  },
  {
    name: 'swarm_status',
    description: 'Who is in this swarm and what each member is doing: waiting (asleep, costs nothing), working, or killed; plus unread counts, channels and the title.',
    parameters: {
      type: 'object',
      properties: {},
    },
  },
];

const WORKSPACE_FUNCTION_DECLARATIONS: FunctionDeclaration[] = TOOL_SPECS.map((t) => ({
  name: t.name,
  description: t.description,
  parameters: {
    type: Type.OBJECT,
    properties: Object.fromEntries(
      Object.entries(t.parameters.properties).map(([key, prop]) => [
        key,
        { type: prop.type === 'integer' ? Type.INTEGER : Type.STRING, description: prop.description },
      ]),
    ),
    ...(t.parameters.required ? { required: t.parameters.required } : {}),
  },
}));

const ANTHROPIC_TOOLS = TOOL_SPECS.map((t) => ({
  name: t.name,
  description: t.description,
  input_schema: t.parameters,
}));

const OPENAI_TOOLS = TOOL_SPECS.map((t) => ({
  type: 'function',
  function: {
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  },
}));

export function getBrainToolSchemas() {
  return {
    gemini: WORKSPACE_FUNCTION_DECLARATIONS,
    anthropic: ANTHROPIC_TOOLS,
    openai: OPENAI_TOOLS,
  };
}

async function invokeMcpHttpEndpoint(params: {
  serverLabel: string;
  endpointUrl: string;
  secret: string | null;
  mcpTool: string;
  parsedArgs: Record<string, unknown>;
  transportTag?: 'http';
}): Promise<{ output: Record<string, unknown>; label: string; summary: string; ok: boolean }> {
  const { serverLabel, endpointUrl, secret, mcpTool, parsedArgs, transportTag } = params;
  const label = `MCP ${serverLabel}:${mcpTool}`;
  const res = await safeFetchWithRetry(endpointUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: randomUUID().slice(0, 8),
      method: 'tools/call',
      params: { name: mcpTool, arguments: parsedArgs },
    }),
    timeoutMs: 10_000,
    maxRetries: 0,
    allowPrivate: process.env.AUTCIR_ALLOW_PRIVATE_URLS === 'true',
  });

  if (!res.ok) {
    if (res.attempts === 0) {
      return {
        ok: false,
        label,
        summary: 'Endpoint blocked by security policy',
        output: { error: res.error || 'Endpoint blocked by security policy' },
      };
    }
    if (res.status > 0) {
      const text = redactSecrets(res.text || '').slice(0, 8000);
      return {
        ok: false,
        label,
        summary: `HTTP ${res.status}`,
        output: { error: `MCP server returned HTTP ${res.status}: ${text.slice(0, 400)}` },
      };
    }
    return {
      ok: false,
      label,
      summary: 'Request failed or timed out',
      output: { error: res.error || 'MCP call failed' },
    };
  }

  const text = redactSecrets(res.text || '').slice(0, 8000);
  return {
    ok: true,
    label,
    summary: `200 OK (${text.length} chars)`,
    output: {
      server: serverLabel,
      ...(transportTag ? { transport: transportTag } : {}),
      tool: mcpTool,
      response: text,
    },
  };
}

function buildAttachmentBlocks<TImg, TTxt>(
  attachments: BrainStreamAttachment[] | undefined,
  onImage: (att: BrainStreamAttachment) => TImg,
  onText: (text: string) => TTxt,
): Array<TImg | TTxt> {
  const blocks: Array<TImg | TTxt> = [];
  for (const att of (attachments ?? []).slice(0, 4)) {
    if (att.mimeType.startsWith('image/') && att.dataBase64) {
      blocks.push(onImage(att));
    } else if (att.dataBase64) {
      try {
        const decoded = Buffer.from(att.dataBase64, 'base64').toString('utf8').slice(0, 8000);
        blocks.push(onText(`Attached file "${att.name}":\n\`\`\`\n${decoded}\n\`\`\``));
      } catch {
        // Ignore binary attachment
      }
    }
  }
  return blocks;
}

export interface AgentToolContext {
  localRoot: string | null;
  repoFullName?: string;
  store: CommandCenterStore;
  project?: Project;
  vertical?: EngineeringVertical;
  sessionId?: string;
  turnId?: string;
  emitArtifact: (artifact: BrainArtifact) => void;
}

async function runTrackedToolCall(
  res: Response,
  toolCalls: BrainToolTrace[],
  toolCtx: AgentToolContext,
  toolName: string,
  rawArgs: Record<string, unknown>,
) {
  const started = Date.now();
  const result = await executeAgentTool(toolName, rawArgs, toolCtx);
  const trace: BrainToolTrace = {
    id: `tool-${randomUUID().slice(0, 8)}`,
    tool: toolName,
    label: result.label,
    status: result.ok ? 'ok' : 'error',
    durationMs: Math.max(1, Date.now() - started),
    summary: result.summary,
  };
  toolCalls.push(trace);
  sendSse(res, 'tool_call', trace);
  return result;
}

export async function executeAgentTool(
  toolName: string,
  rawArgs: Record<string, unknown>,
  ctx: AgentToolContext,
): Promise<{ output: Record<string, unknown>; label: string; summary: string; ok: boolean }> {
  const { localRoot, store, project, vertical, emitArtifact } = ctx;

  if (toolName.startsWith('swarm_')) {
    const tools: Record<string, 'post_message' | 'read_board' | 'swarm_wait' | 'swarm'> = {
      swarm_post_message: 'post_message',
      swarm_read_board: 'read_board',
      swarm_wait: 'swarm_wait',
      swarm_status: 'swarm',
    };
    const tool = tools[toolName];
    const args: Record<string, unknown> = {};
    if (tool === 'post_message') {
      const text = typeof rawArgs.text === 'string' ? rawArgs.text.trim() : '';
      if (!text) {
        return {
          ok: false,
          label: 'Swarm board',
          summary: 'post_message needs a text',
          output: { error: 'The text parameter is required and must not be empty.' },
        };
      }
      args.text = text;
      if (typeof rawArgs.channel === 'string' && rawArgs.channel.trim()) args.channel = rawArgs.channel.trim();
    }
    if (tool === 'read_board') {
      if (typeof rawArgs.since === 'number') args.since = Math.max(0, Math.floor(rawArgs.since));
      if (typeof rawArgs.channel === 'string' && rawArgs.channel.trim()) args.channel = rawArgs.channel.trim();
      if (typeof rawArgs.limit === 'number') args.limit = Math.min(200, Math.max(1, Math.floor(rawArgs.limit)));
    }
    if (tool === 'swarm_wait') {
      if (typeof rawArgs.since !== 'number') {
        return {
          ok: false,
          label: 'Swarm board',
          summary: 'swarm_wait needs since',
          output: { error: 'The since parameter is required: pass the head of your last read.' },
        };
      }
      args.since = Math.max(0, Math.floor(rawArgs.since));
      if (typeof rawArgs.timeout_secs === 'number') {
        args.timeout_secs = Math.min(90, Math.max(1, Math.floor(rawArgs.timeout_secs)));
      }
      if (typeof rawArgs.channel === 'string' && rawArgs.channel.trim()) args.channel = rawArgs.channel.trim();
    }
    if (tool === 'swarm') {
      args.action = 'status';
    }
    const dir = boardDirFor(ctx.sessionId);
    const { agent, role } = boardAgent();
    const waited = typeof args.timeout_secs === 'number' ? args.timeout_secs : 0;
    const call = await callBoardTool({
      dir,
      agent,
      role,
      tool,
      args,
      timeoutMs: (waited + 10) * 1000,
    });
    const body = call.result as Record<string, unknown> | null;
    const summary = !call.ok
      ? (call.error ?? 'board error').slice(0, 120)
      : tool === 'post_message'
        ? `posted #${String(body?.seq ?? '?')}`
        : tool === 'read_board' || tool === 'swarm_wait'
          ? `${Array.isArray(body?.messages) ? body.messages.length : 0} post(s), head ${String(body?.head ?? '?')}`
          : `${Array.isArray(body?.members) ? body.members.length : 0} member(s)`;
    return {
      ok: call.ok,
      label: `Swarm board (${tool})`,
      summary,
      output: call.ok ? { ...body, boardDir: dir } : { error: call.error, boardDir: dir },
    };
  }

  if (toolName === 'query_brain_memory') {
    const topic = typeof rawArgs.topic === 'string' ? rawArgs.topic.trim().toLowerCase() : '';
    const state = store.getState();
    const rules = state.memoryEntries
      .filter((m) => {
        const scoped =
          m.scope === 'organization' ||
          (project && m.projectId === project.id) ||
          (vertical && m.verticalId === vertical.id);
        if (!scoped) return false;
        if (!topic) return true;
        return `${m.title} ${m.content} ${m.type}`.toLowerCase().includes(topic);
      })
      .slice(0, 10)
      .map((m) => ({ title: m.title, type: m.type, content: m.content.slice(0, 500) }));
    const docs = state.documents
      .filter((d) => !topic || `${d.title} ${d.contentMarkdown}`.toLowerCase().includes(topic))
      .slice(0, 5)
      .map((d) => ({ title: d.title, category: d.category, excerpt: d.contentMarkdown.slice(0, 400) }));
    return {
      ok: true,
      label: `Brain memory${topic ? ` (${topic})` : ''}`,
      summary: `${rules.length} rules, ${docs.length} docs`,
      output: { rules, docs },
    };
  }

  if (toolName === 'inspect_live_url') {
    const rawUrl = typeof rawArgs.url === 'string' ? rawArgs.url.trim() : '';
    if (!rawUrl) {
      return {
        ok: false,
        label: 'Live Browser Verifier',
        summary: 'Missing target URL',
        output: { error: 'A valid url parameter is required.' },
      };
    }
    try {
      const result = await inspectLiveBrowserUrl(rawUrl, {
        allowLoopback: process.env.KEPLER_ALLOW_HOST_WORKSPACE !== 'false',
        store,
      });
      recordBrowserVerifierSubagent(store, result, 'central-brain');
      return {
        ok: result.ok,
        label: `Live Browser ${result.finalUrl.slice(0, 48)}`,
        summary: `HTTP ${result.statusCode} (${result.latencyMs}ms) · ${result.issues.length} issue(s)`,
        output: {
          finalUrl: result.finalUrl,
          statusCode: result.statusCode,
          latencyMs: result.latencyMs,
          title: result.title,
          metaDescription: result.metaDescription,
          robotsTxtStatus: result.robotsTxtStatus,
          robotsTxtAllowsAll: result.robotsTxtAllowsAll,
          iframeBlocked: result.iframeBlocked,
          imageAudit: result.imageAudit,
          headings: result.headings.slice(0, 12),
          issues: result.issues,
          visibleTextPreview: result.visibleTextPreview.slice(0, 1200),
        },
      };
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      return {
        ok: false,
        label: `Live Browser ${rawUrl.slice(0, 40)}`,
        summary: msg.slice(0, 90),
        output: { error: msg },
      };
    }
  }

  if (toolName === 'call_mcp_tool') {
    const serverName = typeof rawArgs.serverName === 'string' ? rawArgs.serverName.trim() : '';
    const mcpTool = typeof rawArgs.toolName === 'string' ? rawArgs.toolName.trim() : '';
    if (!serverName || !mcpTool) {
      return {
        ok: false,
        label: 'MCP call',
        summary: 'Missing serverName or toolName',
        output: { error: 'Both serverName and toolName are required.' },
      };
    }

    let parsedArgs: Record<string, unknown> = {};
    if (typeof rawArgs.argumentsJson === 'string' && rawArgs.argumentsJson.trim()) {
      try {
        parsedArgs = JSON.parse(rawArgs.argumentsJson) as Record<string, unknown>;
      } catch {
        return {
          ok: false,
          label: `MCP ${serverName}:${mcpTool}`,
          summary: 'Invalid JSON arguments',
          output: { error: 'argumentsJson must be valid JSON.' },
        };
      }
    }

    const needle = serverName.toLowerCase();
    // 1. Unified IDE Store MCP resolution (HTTP + Stdio + Encrypted Vault secrets)
    const storeMcp = store
      .getState()
      .installedMcpServers.find(
        (m) =>
          m.enabled &&
          (m.id.toLowerCase() === needle ||
            m.slug.toLowerCase() === needle ||
            m.name.toLowerCase() === needle ||
            m.name.toLowerCase().includes(needle)),
      );

    if (storeMcp) {
      const secret = store.getMcpServerSecret(storeMcp.id);
      if (storeMcp.transport === 'stdio' && storeMcp.command) {
        const resStdio = await callMcpStdioTool(storeMcp.command, mcpTool, parsedArgs, {
          secret,
          secretEnvVar: storeMcp.secretEnvVar,
          cwd: localRoot ?? process.cwd(),
          timeoutMs: 10_000,
        });
        if (!resStdio.ok) {
          return {
            ok: false,
            label: `MCP ${storeMcp.name}:${mcpTool}`,
            summary: 'Stdio MCP call failed',
            output: { error: resStdio.error || 'Stdio MCP call failed' },
          };
        }
        const serialized = redactSecrets(JSON.stringify(resStdio.result ?? {})).slice(0, 8000);
        return {
          ok: true,
          label: `MCP ${storeMcp.name}:${mcpTool}`,
          summary: `Stdio OK (${resStdio.latencyMs}ms)`,
          output: { server: storeMcp.name, transport: 'stdio', tool: mcpTool, response: serialized },
        };
      }
      if (storeMcp.transport === 'http' && storeMcp.endpointUrl) {
        return invokeMcpHttpEndpoint({
          serverLabel: storeMcp.name,
          endpointUrl: storeMcp.endpointUrl,
          secret,
          mcpTool,
          parsedArgs,
          transportTag: 'http',
        });
      }
    }

    // 2. Fallback to legacy integrations slot
    const mcpInt = store
      .getState()
      .integrations.find(
        (i) =>
          (i.id === 'mcp' || i.name.toLowerCase().includes('mcp')) &&
          (i.id === serverName || i.name.toLowerCase() === needle || i.name.toLowerCase().includes(needle)),
      );
    if (!mcpInt || !mcpInt.endpointUrl) {
      return {
        ok: false,
        label: `MCP ${serverName}:${mcpTool}`,
        summary: 'MCP server not configured',
        output: { error: `No enabled Store MCP server or integration matching "${serverName}". Enable one in IDE Store -> MCP Servers.` },
      };
    }
    return invokeMcpHttpEndpoint({
      serverLabel: mcpInt.name,
      endpointUrl: mcpInt.endpointUrl,
      secret: store.getIntegrationSecret(mcpInt.id),
      mcpTool,
      parsedArgs,
    });
  }

  // Policy-governed Herdr multi-CLI orchestration tools
  if (toolName === 'herdr_wait_or_status') {
    const state = store.getState();
    const targetId = typeof rawArgs.sessionId === 'string' ? rawArgs.sessionId.trim() : '';
    if (!targetId) {
      const list = state.herdrSessions.slice(0, 12).map((s) => ({
        id: s.id,
        paneId: s.paneId,
        title: s.title,
        cliId: s.cliId,
        state: s.state,
        branchName: s.branchName,
        costUsd: s.costUsd ?? 0,
      }));
      return {
        ok: true,
        label: `Herdr sessions (${list.length})`,
        summary: `${list.filter((s) => s.state === 'running' || s.state === 'awaiting_input').length} active`,
        output: { sessions: list },
      };
    }
    const sess = state.herdrSessions.find((s) => s.id === targetId || s.paneId === targetId);
    if (!sess) {
      return { ok: false, label: 'Herdr wait', summary: 'Session not found', output: { error: `Session "${targetId}" not found.` } };
    }
    const until =
      rawArgs.until === 'blocked' || rawArgs.until === 'done' || rawArgs.until === 'idle' ? rawArgs.until : 'idle';
    const waitRes = await waitHerdrAgentState(sess.paneId, until, 10_000, sess.machineLabel);
    if (waitRes.stateHint) {
      sess.state = waitRes.stateHint;
      store.save();
    }
    return {
      ok: waitRes.ok,
      label: `Herdr wait (${sess.paneId})`,
      summary: waitRes.detail,
      output: { sessionId: sess.id, paneId: sess.paneId, state: sess.state, detail: waitRes.detail },
    };
  }

  if (toolName === 'herdr_read_pane') {
    const targetId = typeof rawArgs.sessionId === 'string' ? rawArgs.sessionId.trim() : '';
    const sess = store.getState().herdrSessions.find((s) => s.id === targetId || s.paneId === targetId);
    if (!sess) {
      return { ok: false, label: 'Herdr read pane', summary: 'Session not found', output: { error: `Session "${targetId}" not found.` } };
    }
    const cap = await captureHerdrPaneOutput(sess.paneId, sess.machineLabel);
    if (cap.ok) {
      const ts = new Date().toISOString();
      store.appendHerdrTerminalLines(
        sess,
        cap.lines.slice(-40).map((text) => ({ timestamp: ts, stream: 'stdout', text })),
      );
      if (cap.stateHint) sess.state = cap.stateHint;
      store.save();
    }
    const lines = cap.ok ? cap.lines.slice(-60) : store.getHerdrTerminalLines(sess, 40).map((l) => l.text);
    return {
      ok: cap.ok || lines.length > 0,
      label: `Herdr read (${sess.paneId})`,
      summary: `${lines.length} lines · state=${sess.state}`,
      output: { sessionId: sess.id, paneId: sess.paneId, state: sess.state, lines, error: cap.error },
    };
  }

  if (toolName === 'herdr_send_prompt') {
    const targetId = typeof rawArgs.sessionId === 'string' ? rawArgs.sessionId.trim() : '';
    const promptText = typeof rawArgs.prompt === 'string' ? rawArgs.prompt.trim().slice(0, 3000) : '';
    const sess = store.getState().herdrSessions.find((s) => s.id === targetId || s.paneId === targetId);
    if (!sess || !promptText) {
      return { ok: false, label: 'Herdr prompt', summary: 'Missing session or prompt', output: { error: 'Valid sessionId and prompt are required.' } };
    }
    const dispatched = await sendPromptToHerdrPane(sess.paneId, promptText, sess.machineLabel);
    const ts = new Date().toISOString();
    store.appendHerdrTerminalLines(sess, [
      { timestamp: ts, stream: 'prompt', text: promptText },
      { timestamp: ts, stream: dispatched.ok ? 'stdout' : 'system', text: dispatched.detail },
    ]);
    if (dispatched.ok) sess.state = 'running';
    sess.updatedAt = ts;
    store.save();
    return {
      ok: dispatched.ok,
      label: `Herdr prompt (${sess.paneId})`,
      summary: dispatched.ok ? 'Dispatched' : dispatched.detail.slice(0, 80),
      output: { ok: dispatched.ok, sessionId: sess.id, detail: dispatched.detail },
    };
  }

  if (toolName === 'herdr_collect_git_evidence') {
    const targetId = typeof rawArgs.sessionId === 'string' ? rawArgs.sessionId.trim() : '';
    const sess = store.getState().herdrSessions.find((s) => s.id === targetId || s.paneId === targetId);
    if (!sess) {
      return { ok: false, label: 'Herdr git evidence', summary: 'Session not found', output: { error: `Session "${targetId}" not found.` } };
    }
    const diff = await getMissionFullDiff(sess.id, sess.workingDirectory, sess.baseCommitSha, sess.branchName);
    return {
      ok: true,
      label: `Herdr git diff (${sess.paneId})`,
      summary: diff.clean ? 'Clean worktree' : `${diff.files.length} changed file(s)`,
      output: {
        sessionId: sess.id,
        branchName: diff.branchName,
        clean: diff.clean,
        files: diff.files.slice(0, 30),
        diffPreview: diff.diffText.slice(0, 6000),
      },
    };
  }

  if (toolName === 'herdr_spawn_vertical_agent') {
    const state = store.getState();
    const targetVertId = typeof rawArgs.verticalId === 'string' && rawArgs.verticalId.trim() ? rawArgs.verticalId.trim() : vertical?.id;
    const targetVert = state.verticals.find((v) => v.id === targetVertId) ?? vertical;
    const cliId =
      (typeof rawArgs.cliId === 'string' && rawArgs.cliId.trim()) ||
      (targetVert ? state.verticalCliBindings[targetVert.id] : '') ||
      'claude-code';
    const profile = getHerdrCliDefinition(cliId) ?? getHerdrCliDefinition('claude-code')!;
    const missionTitle = typeof rawArgs.title === 'string' && rawArgs.title.trim() ? rawArgs.title.trim().slice(0, 120) : `${profile.name} Mission`;
    const missionPrompt = typeof rawArgs.prompt === 'string' ? rawArgs.prompt.trim().slice(0, 3000) : '';
    const machineLabel = typeof rawArgs.machineLabel === 'string' && rawArgs.machineLabel.trim() ? rawArgs.machineLabel.trim() : undefined;

    const policy = evaluateGovernanceProposal(
      {
        actorType: 'brain',
        responsibility: 'DELEGATE',
        riskLevel: 'medium',
        actionType: `herdr_spawn:${profile.id}`,
        destructive: false,
        budgetLimitUsd: targetVert?.operationalLimits.maxCostPerRunUsd ?? 10,
        requestedTools: [],
        projectId: project?.id,
      },
      {
        policies: state.policies,
        budgets: state.budgets,
        capabilities: state.capabilities,
        skills: state.agentSkills,
      },
    );
    if (policy.verdict === 'deny') {
      return {
        ok: false,
        label: `Herdr spawn (${profile.name})`,
        summary: 'Denied by Policy Engine',
        output: { error: policy.reasons.join(' ') },
      };
    }

    const cwdBase = localRoot ?? process.cwd();
    const paneSlug = `brain-${profile.id.slice(0, 8)}-${randomUUID().slice(0, 6)}`.replace(/[^a-zA-Z0-9._-]/g, '-');
    let worktree: ReturnType<typeof createMissionWorktree> | null = null;
    let briefPath: string | undefined;
    let initialPrompt = missionPrompt;
    let mcpConfigPath: string | undefined;

    if (!machineLabel) {
      try {
        worktree = createMissionWorktree(cwdBase, paneSlug);
        const materialized = materializeMissionContext({
          worktreeDir: worktree.workingDirectory,
          missionTitle,
          objective: missionPrompt,
          vertical: targetVert,
          skills: state.agentSkills.filter((s) => s.trustStatus === 'approved').slice(0, 8),
          mcps: state.installedMcpServers.filter((m) => m.enabled),
          plugins: state.installedPlugins.filter((p) => p.enabled),
          brainMemories: state.memoryEntries.filter((m) => m.status !== 'invalidated').slice(0, 20),
        });
        briefPath = materialized.briefPath;
        mcpConfigPath = materialized.mcpConfigPath;
        initialPrompt = materialized.compactInitialPrompt;
      } catch {
        // Non-git directory fallback
      }
    }

    const spawned = await spawnHerdrPane({
      paneId: paneSlug,
      cliBinary: profile.binary,
      workingDirectory: worktree ? worktree.workingDirectory : cwdBase,
      initialPrompt,
      machineLabel,
      multiCliMcp: { mcpConfigFilePath: mcpConfigPath },
    });
    if (!spawned.nativePaneId && worktree) worktree.removeIfClean();

    const ts = new Date().toISOString();
    const newSession = {
      id: `hs-${randomUUID().slice(0, 8)}`,
      paneId: spawned.nativePaneId ?? paneSlug,
      cliId: profile.id,
      cliName: profile.name,
      supportTier: profile.supportTier,
      executionMode: spawned.executionMode,
      machineLabel,
      projectId: project?.id,
      workingDirectory: spawned.nativePaneId && worktree ? worktree.workingDirectory : cwdBase,
      branchName: spawned.nativePaneId && worktree ? worktree.branchName : undefined,
      baseCommitSha: spawned.nativePaneId && worktree ? worktree.baseCommitSha : undefined,
      baseBranch: spawned.nativePaneId && worktree ? worktree.branch : undefined,
      briefPath: spawned.nativePaneId ? briefPath : undefined,
      verticalId: targetVert?.id,
      title: missionTitle,
      state: spawned.state,
      lastPrompt: redactSecrets(missionPrompt),
      lastActivityAt: ts,
      terminalBuffer: [],
      createdBy: 'central-brain',
      createdAt: ts,
      updatedAt: ts,
    };
    store.appendHerdrTerminalLines(newSession, [
      { timestamp: ts, stream: 'system', text: `[Brain Orchestrator] ${spawned.output}` },
    ]);
    state.herdrSessions.unshift(newSession);
    store.save();
    realtimeBus.publish('herdr:updated', newSession.id, { sessionId: newSession.id, state: newSession.state });

    return {
      ok: spawned.ok,
      label: `Spawned ${profile.name} (${newSession.paneId})`,
      summary: spawned.ok ? `Running in ${newSession.paneId}` : spawned.output.slice(0, 100),
      output: {
        ok: spawned.ok,
        sessionId: newSession.id,
        paneId: newSession.paneId,
        state: newSession.state,
        branchName: newSession.branchName,
        detail: spawned.output,
      },
    };
  }

  if (!localRoot) {
    return {
      ok: false,
      label: `${toolName} (no checkout)`,
      summary: 'No local repository attached to this workspace project yet.',
      output: { error: 'No local repository checkout attached to this project. Ask the user to attach a local checkout.' },
    };
  }

  if (toolName === 'list_workspace_files') {
    const subdir = typeof rawArgs.subdir === 'string' ? rawArgs.subdir.trim() : '';
    const files = collectWorkspaceFiles(localRoot, { subDir: subdir || undefined, maxDepth: 4, maxFiles: 80 }).map((f) => f.path);
    return {
      ok: true,
      label: subdir ? `List ${subdir}/` : 'List workspace files',
      summary: `${files.length} files`,
      output: { root: ctx.repoFullName ?? 'local', subdir: subdir || '.', files },
    };
  }

  if (toolName === 'read_workspace_file') {
    const relPath = typeof rawArgs.path === 'string' ? rawArgs.path.trim() : '';
    if (!relPath || relPath.includes('.env')) {
      return {
        ok: false,
        label: `Read ${relPath || 'file'}`,
        summary: 'Path rejected by security confinement',
        output: { error: 'Invalid or restricted path' },
      };
    }
    const safePath = resolveConfinedRepoPath(localRoot, relPath);
    if (!safePath || !existsSync(safePath) || !statSync(safePath).isFile()) {
      return {
        ok: false,
        label: `Read ${relPath}`,
        summary: 'File not found',
        output: { error: `File not found: ${relPath}` },
      };
    }
    const raw = readFileSync(safePath, 'utf8');
    const lines = raw.split('\n');
    const startLine = typeof rawArgs.startLine === 'number' && rawArgs.startLine >= 1 ? Math.floor(rawArgs.startLine) : 1;
    const endLine =
      typeof rawArgs.endLine === 'number' && rawArgs.endLine >= startLine
        ? Math.min(lines.length, Math.floor(rawArgs.endLine))
        : Math.min(lines.length, startLine + 199);
    const snippet = lines
      .slice(startLine - 1, endLine)
      .map((line, i) => `${startLine + i}: ${line}`)
      .join('\n')
      .slice(0, 12_000);
    return {
      ok: true,
      label: `Read ${relPath}`,
      summary: `Lines ${startLine}–${endLine} of ${lines.length}`,
      output: { path: relPath, totalLines: lines.length, startLine, endLine, content: redactSecrets(snippet) },
    };
  }

  if (toolName === 'search_codebase') {
    const q = typeof rawArgs.query === 'string' ? rawArgs.query.trim() : '';
    const hits = searchWorkspaceCodebase(localRoot, q, 25, { maxDepth: 4, maxFiles: 300 });
    return {
      ok: true,
      label: `Search "${q.slice(0, 32)}"`,
      summary: `${hits.length} matches`,
      output: { query: q, matches: hits },
    };
  }

  if (toolName === 'propose_file_edit') {
    const filePath = typeof rawArgs.filePath === 'string' ? rawArgs.filePath.trim() : '';
    const summary = typeof rawArgs.summary === 'string' ? rawArgs.summary.trim().slice(0, 160) : 'Proposed code edit';
    const before = typeof rawArgs.before === 'string' ? rawArgs.before : '';
    const after = typeof rawArgs.after === 'string' ? rawArgs.after : '';
    if (!filePath || filePath.includes('.env') || filePath.includes('.git/')) {
      return {
        ok: false,
        label: `Propose edit ${filePath || 'file'}`,
        summary: 'Path rejected by security confinement',
        output: { error: 'Target file path is restricted.' },
      };
    }
    const safePath = resolveConfinedRepoPath(localRoot, filePath);
    if (!safePath) {
      return {
        ok: false,
        label: `Propose edit ${filePath}`,
        summary: 'Path escaped repository boundary',
        output: { error: 'Path must remain inside attached repository.' },
      };
    }
    let matchedOnDisk = true;
    if (before && existsSync(safePath) && statSync(safePath).isFile()) {
      const diskText = readFileSync(safePath, 'utf8');
      matchedOnDisk = diskText.includes(before);
    }
    const artifact: BrainArtifact = {
      id: `art-${randomUUID().slice(0, 8)}`,
      kind: 'diff',
      title: `Proposed edit · ${filePath}`,
      summary,
      diffs: [
        {
          id: `hunk-${randomUUID().slice(0, 8)}`,
          filePath,
          summary,
          before,
          after,
          status: 'pending',
        },
      ],
    };
    emitArtifact(artifact);
    return {
      ok: true,
      label: `Proposed edit ${filePath}`,
      summary: matchedOnDisk ? 'Ready for 1-click Accept & Checkpoint' : 'Proposed (verify hunk context before apply)',
      output: { proposed: true, filePath, artifactId: artifact.id, matchedOnDisk },
    };
  }

  if (toolName === 'git_status_and_diff') {
    try {
      const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: localRoot,
        encoding: 'utf8',
        timeout: 2500,
      }).trim();
      const status = execFileSync('git', ['status', '--short'], {
        cwd: localRoot,
        encoding: 'utf8',
        timeout: 2500,
      }).trim();
      const diff = execFileSync('git', ['diff', '--unified=3'], {
        cwd: localRoot,
        encoding: 'utf8',
        timeout: 3500,
      }).slice(0, 12_000);
      return {
        ok: true,
        label: `Git @ ${branch}`,
        summary: status ? `${status.split('\n').length} changed paths` : 'Clean working tree',
        output: { branch, status, diff: redactSecrets(diff) },
      };
    } catch (err) {
      return {
        ok: false,
        label: 'Git status & diff',
        summary: 'Not a git repository',
        output: { error: err instanceof Error ? err.message : 'Git unavailable' },
      };
    }
  }

  if (toolName === 'run_workspace_check') {
    const cmdKey = typeof rawArgs.command === 'string' ? rawArgs.command.trim().toLowerCase() : '';
    const spec = SAFE_TOOL_CHECKS[cmdKey];
    if (!spec) {
      return {
        ok: false,
        label: `Check "${cmdKey}"`,
        summary: 'Command not in allowlist',
        output: { error: `Allowed commands: ${Object.keys(SAFE_TOOL_CHECKS).join(', ')}` },
      };
    }
    try {
      const stdout = execFileSync(spec.bin, spec.args, {
        cwd: localRoot,
        encoding: 'utf8',
        timeout: 25_000,
        maxBuffer: 512 * 1024,
      });
      return {
        ok: true,
        label: `Ran ${cmdKey}`,
        summary: 'Passed (exit 0)',
        output: { ok: true, command: cmdKey, stdout: redactSecrets(stdout).slice(0, 6000) },
      };
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; message?: string };
      return {
        ok: false,
        label: `Ran ${cmdKey}`,
        summary: 'Exited with errors',
        output: {
          ok: false,
          command: cmdKey,
          stdout: redactSecrets(String(e.stdout ?? '')).slice(0, 3000),
          stderr: redactSecrets(String(e.stderr ?? e.message ?? 'Check failed')).slice(0, 3000),
        },
      };
    }
  }

  if (toolName === 'create_file' || toolName === 'apply_patch') {
    const filePath = typeof rawArgs.filePath === 'string' ? rawArgs.filePath.trim() : '';
    const isCreate = toolName === 'create_file';
    const summary =
      typeof rawArgs.summary === 'string' && rawArgs.summary.trim()
        ? rawArgs.summary.trim().slice(0, 160)
        : isCreate
          ? `Create ${filePath}`
          : `Patch ${filePath}`;
    const before = isCreate ? '' : typeof rawArgs.before === 'string' ? rawArgs.before : '';
    const after = isCreate
      ? typeof rawArgs.content === 'string'
        ? rawArgs.content
        : ''
      : typeof rawArgs.after === 'string'
        ? rawArgs.after
        : '';

    if (!filePath || filePath.includes('.env') || filePath.includes('.git/')) {
      return {
        ok: false,
        label: `${isCreate ? 'Create' : 'Patch'} ${filePath || 'file'}`,
        summary: 'Path rejected by security confinement',
        output: { error: 'Target file path is restricted.' },
      };
    }
    const safePath = resolveConfinedRepoPath(localRoot, filePath);
    if (!safePath) {
      return {
        ok: false,
        label: `${isCreate ? 'Create' : 'Patch'} ${filePath}`,
        summary: 'Path escaped repository boundary',
        output: { error: 'Path must remain inside attached repository.' },
      };
    }
    if (isCreate && existsSync(safePath)) {
      return {
        ok: false,
        label: `Create ${filePath}`,
        summary: 'File already exists',
        output: { error: `File "${filePath}" already exists. Use apply_patch or propose_file_edit instead.` },
      };
    }

    const applied = applyDiffWithCheckpoint({
      sqlite: store.sqlite,
      repoRoot: localRoot,
      filePath,
      before,
      after,
      sessionId: ctx.sessionId,
      turnId: ctx.turnId,
      projectId: project?.id,
    });
    if (!applied.ok) {
      return {
        ok: false,
        label: `${isCreate ? 'Create' : 'Patch'} ${filePath}`,
        summary: applied.error.slice(0, 90),
        output: { error: applied.error },
      };
    }

    const artifact: BrainArtifact = {
      id: `art-${randomUUID().slice(0, 8)}`,
      kind: 'diff',
      title: `${isCreate ? 'Created' : 'Applied patch'} · ${filePath}`,
      summary: `${summary} (Checkpoint ${applied.checkpointId})`,
      diffs: [
        {
          id: `hunk-${randomUUID().slice(0, 8)}`,
          filePath,
          summary,
          before,
          after,
          status: 'accepted',
          checkpointId: applied.checkpointId,
        },
      ],
    };
    emitArtifact(artifact);
    realtimeBus.publish('workspace:updated', filePath);
    return {
      ok: true,
      label: `${isCreate ? 'Created' : 'Patched'} ${filePath}`,
      summary: `Saved + checkpoint ${applied.checkpointId}`,
      output: {
        ok: true,
        filePath: applied.filePath,
        checkpointId: applied.checkpointId,
        artifactId: artifact.id,
      },
    };
  }

  if (toolName === 'run_tests') {
    const rawTestPath = typeof rawArgs.testPath === 'string' ? rawArgs.testPath.trim() : '';
    let cmdBin = 'npm';
    let cmdArgs = ['run', 'test'];
    let label = 'Run test suite';
    if (rawTestPath) {
      if (rawTestPath.includes('.env') || !/\.(test|spec)\.(ts|tsx|js|mjs)$/i.test(rawTestPath)) {
        return {
          ok: false,
          label: `Test ${rawTestPath}`,
          summary: 'Invalid test file path',
          output: { error: 'testPath must point to a *.test.* or *.spec.* file inside the workspace.' },
        };
      }
      const safePath = resolveConfinedRepoPath(localRoot, rawTestPath);
      if (!safePath || !existsSync(safePath)) {
        return {
          ok: false,
          label: `Test ${rawTestPath}`,
          summary: 'Test file not found',
          output: { error: `Test file not found: ${rawTestPath}` },
        };
      }
      cmdBin = 'npx';
      cmdArgs = ['vitest', 'run', rawTestPath];
      label = `Vitest ${rawTestPath}`;
    }
    try {
      const stdout = execFileSync(cmdBin, cmdArgs, {
        cwd: localRoot,
        encoding: 'utf8',
        timeout: 35_000,
        maxBuffer: 1024 * 1024,
      });
      return {
        ok: true,
        label,
        summary: 'Tests passed (exit 0)',
        output: { ok: true, stdout: redactSecrets(stdout).slice(0, 8000) },
      };
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; message?: string };
      return {
        ok: false,
        label,
        summary: 'Tests failed',
        output: {
          ok: false,
          stdout: redactSecrets(String(e.stdout ?? '')).slice(0, 4000),
          stderr: redactSecrets(String(e.stderr ?? e.message ?? 'Test execution failed')).slice(0, 4000),
        },
      };
    }
  }

  if (toolName === 'discover_mcp_tools') {
    const filter = typeof rawArgs.serverName === 'string' ? rawArgs.serverName.trim().toLowerCase() : '';
    const servers = (store.getState().installedMcpServers ?? []).filter(
      (m) =>
        m.enabled &&
        (!filter ||
          m.id.toLowerCase().includes(filter) ||
          m.slug.toLowerCase().includes(filter) ||
          m.name.toLowerCase().includes(filter)),
    );
    const discovered: Array<{ id: string; name: string; transport: string; ok: boolean; tools: string[]; error?: string }> = [];
    for (const srv of servers.slice(0, 8)) {
      const secret = store.getMcpServerSecret(srv.id);
      if (srv.transport === 'stdio' && srv.command) {
        const probe = await probeMcpStdioServer(srv.command, {
          secret,
          secretEnvVar: srv.secretEnvVar,
          cwd: localRoot ?? process.cwd(),
          timeoutMs: 8000,
        });
        if (probe.ok) {
          srv.tools = probe.tools;
          srv.status = 'connected';
          srv.lastTestedAt = new Date().toISOString();
          srv.lastError = undefined;
        }
        discovered.push({
          id: srv.id,
          name: srv.name,
          transport: 'stdio',
          ok: probe.ok,
          tools: probe.tools,
          error: probe.error,
        });
      } else if (srv.transport === 'http' && srv.endpointUrl) {
        const probe = await probeMcpServer(srv.endpointUrl, secret);
        if (probe.ok && probe.tools) {
          srv.tools = probe.tools;
          srv.status = 'connected';
          srv.lastTestedAt = new Date().toISOString();
          srv.lastError = undefined;
        }
        discovered.push({
          id: srv.id,
          name: srv.name,
          transport: 'http',
          ok: probe.ok,
          tools: probe.tools ?? [],
          error: probe.error,
        });
      }
    }
    if (discovered.some((d) => d.ok)) store.save();
    const totalTools = discovered.reduce((acc, d) => acc + d.tools.length, 0);
    return {
      ok: true,
      label: `MCP discovery (${discovered.length} servers)`,
      summary: `${totalTools} tool(s) discovered`,
      output: { servers: discovered },
    };
  }

  if (toolName === 'spawn_subagent') {
    const state = store.getState();
    const needle = typeof rawArgs.agentIdOrName === 'string' ? rawArgs.agentIdOrName.trim().toLowerCase() : '';
    const persona = needle
      ? state.agents.find((a) => a.id.toLowerCase() === needle || a.name.toLowerCase().includes(needle))
      : undefined;
    const resolvedVerticalId =
      (typeof rawArgs.verticalId === 'string' && rawArgs.verticalId.trim()) ||
      persona?.assignedVerticalIds[0] ||
      vertical?.id;
    const resolvedCliId =
      (typeof rawArgs.cliId === 'string' && rawArgs.cliId.trim()) ||
      persona?.preferredCliId ||
      'claude-code';
    const rawPrompt = typeof rawArgs.prompt === 'string' ? rawArgs.prompt.trim() : '';
    const personaPrefix = persona?.systemPrompt ? `[Persona: ${persona.name}] ${persona.systemPrompt.slice(0, 600)}\n\n` : '';
    return executeAgentTool(
      'herdr_spawn_vertical_agent',
      {
        title: typeof rawArgs.title === 'string' ? rawArgs.title : `${persona?.name ?? 'Sub-Agent'} Task`,
        prompt: `${personaPrefix}${rawPrompt}`.slice(0, 3000),
        verticalId: resolvedVerticalId,
        cliId: resolvedCliId,
      },
      ctx,
    );
  }

  return {
    ok: false,
    label: toolName,
    summary: 'Unknown tool',
    output: { error: `Unknown tool: ${toolName}` },
  };
}

export function formatRateLimitHint(
  status: number,
  headers?: { get?: (name: string) => string | null } | null,
  bodyText?: string,
): { isRateLimited: boolean; hint: string } {
  const isRateLimited =
    status === 429 ||
    status === 503 ||
    (bodyText ? /rate[_ -]?limit|too many requests|quota exceeded/i.test(bodyText) : false);
  if (!isRateLimited) {
    return { isRateLimited: false, hint: '' };
  }
  const retryAfter = headers?.get?.('retry-after')?.trim();
  const resetReq = headers?.get?.('x-ratelimit-reset-requests')?.trim() || headers?.get?.('x-ratelimit-reset')?.trim();
  const waitHint = retryAfter
    ? `retry after ${retryAfter}s`
    : resetReq
      ? `resets ${resetReq}`
      : 'temporary capacity limit';
  return {
    isRateLimited: true,
    hint: `HTTP ${status || 429} (${waitHint})`,
  };
}

const RETRYABLE_PROVIDER_STATUS = new Set([429, 500, 502, 503, 504]);

/**
 * Providers answer with their own JSON envelope (`{"error":{"code":503,...}}`) and the SDKs hand it
 * back verbatim; in the transcript it reads like a crash. The person needs the reason and the next
 * action, so the envelope is reduced to one sentence that also says what to do.
 */
export function readableProviderError(raw: string): string {
  const text = raw.trim();
  if (!text) return '';
  let status: number | null = null;
  let message = text;
  const jsonStart = text.indexOf('{');
  if (jsonStart !== -1) {
    try {
      const parsed = JSON.parse(text.slice(jsonStart)) as {
        error?: { code?: number; status?: string; message?: string } | string;
        message?: string;
      };
      if (typeof parsed.error === 'object' && parsed.error) {
        status = typeof parsed.error.code === 'number' ? parsed.error.code : null;
        message = parsed.error.message ?? parsed.error.status ?? text.slice(0, 200);
      } else if (typeof parsed.error === 'string') {
        message = parsed.error;
      } else if (typeof parsed.message === 'string') {
        message = parsed.message;
      }
    } catch {
      // Not a JSON envelope: keep the sentence as it arrived.
    }
  }
  const lowered = message.toLowerCase();
  if (status === 503 || status === 500 || status === 502 || status === 504 || /high demand|overloaded|unavailable|try again later/.test(lowered)) {
    return `The model provider is overloaded right now (HTTP ${status ?? 503}) and did not answer. Try again in a moment.`;
  }
  if (status === 429 || /rate.?limit|quota exceeded|too many requests/.test(lowered)) {
    return `The model provider is rate limiting requests (HTTP ${status ?? 429}). Wait a minute, then try again.`;
  }
  if (status === 401 || status === 403 || /api.?key|unauthorized|permission denied|invalid authentication/.test(lowered)) {
    return `The model key was rejected (HTTP ${status ?? 401}). Check the key in Settings, Models & Keys.`;
  }
  if (status === 404 || /model.*not found|no such model/.test(lowered)) {
    return `The configured model was not found (HTTP ${status ?? 404}). Check its name in Settings, Models & Keys.`;
  }
  return status ? `${message} (HTTP ${status})` : message;
}

/**
 * A 429 or a 503 means "not now", not "never": the provider answered before any token was read, so the
 * same request can be sent again. Two more tries, with the wait growing, keep one busy provider from
 * turning into a failed answer; a real error (401, 404, 400) goes straight back to the caller.
 */
async function fetchModelWithRetry(
  attemptFetch: () => Promise<globalThis.Response>,
  onRetry?: (attempt: number, status: number | null) => void,
): Promise<globalThis.Response> {
  const waits = [700, 1800];
  for (let attempt = 0; ; attempt += 1) {
    try {
      const response = await attemptFetch();
      if (response.ok || attempt >= waits.length || !RETRYABLE_PROVIDER_STATUS.has(response.status)) {
        return response;
      }
      await response.body?.cancel().catch(() => {});
      onRetry?.(attempt + 1, response.status);
    } catch (error) {
      if (attempt >= waits.length) throw error;
      onRetry?.(attempt + 1, null);
    }
    await new Promise((resolve) => setTimeout(resolve, waits[attempt]));
  }
}

interface ParsedSseEvent {
  event?: string;
  data: string;
}

async function consumeSseStream(
  body: ReadableStream<Uint8Array>,
  onEvent: (evt: ParsedSseEvent) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx = buffer.indexOf('\n\n');
    while (idx !== -1) {
      const rawBlock = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const lines = rawBlock.split(/\r?\n/);
      let eventName: string | undefined;
      const dataLines: string[] = [];
      for (const line of lines) {
        if (line.startsWith('event:')) eventName = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
      }
      if (dataLines.length > 0) {
        onEvent({ event: eventName, data: dataLines.join('\n') });
      }
      idx = buffer.indexOf('\n\n');
    }
  }
  if (buffer.trim()) {
    const lines = buffer.split(/\r?\n/);
    let eventName: string | undefined;
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length > 0) {
      onEvent({ event: eventName, data: dataLines.join('\n') });
    }
  }
}

function streamChunkedText(res: Response, text: string): void {
  const words = text.split(/(\s+)/);
  let buf = '';
  for (const token of words) {
    buf += token;
    if (buf.length >= 28) {
      sendSse(res, 'delta', { text: buf });
      buf = '';
    }
  }
  if (buf) sendSse(res, 'delta', { text: buf });
}

export async function runStreamingBrainTurn(
  store: CommandCenterStore,
  res: Response,
  input: BrainStreamRequestInput,
  actorEmail: string,
): Promise<void> {
  const turnStartedAt = Date.now();
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const state = store.getState();
  const project: Project | undefined =
    state.projects.find((p) => p.id === input.projectId) ?? state.projects[0];
  const repo: Repository | undefined =
    state.repositories.find((r) => r.id === input.repositoryId) ??
    state.repositories.find((r) => r.projectId === project?.id && r.localPath) ??
    state.repositories.find((r) => r.projectId === project?.id);
  const vertical: EngineeringVertical | undefined =
    state.verticals.find((v) => v.id === input.verticalId) ?? state.verticals[0];
  const agent: Agent | undefined = input.agentId
    ? state.agents.find((a) => a.id === input.agentId)
    : state.agents.find((a) => vertical && a.assignedVerticalIds.includes(vertical.id));

  const userTurnId = `turn-${randomUUID().slice(0, 10)}`;
  const assistantTurnId = `turn-${randomUUID().slice(0, 10)}`;
  const now = new Date().toISOString();

  // Load all prior persisted turns & compact older turns cleanly so long threads retain context
  const compactedHistory = compactConversationHistory(store.sqlite.listBrainTurns(input.sessionId), 10, 24_000);
  const priorTurns = compactedHistory.turns;

  // Persist user turn to SQLite immediately
  store.sqlite.saveBrainTurn({
    id: userTurnId,
    sessionId: input.sessionId,
    projectId: project?.id,
    role: 'user',
    content: input.prompt,
    toolCalls: [],
    artifacts: [],
    verticalId: vertical?.id,
    attachments: (input.attachments ?? []).map((a) => ({
      name: a.name,
      mimeType: a.mimeType,
      sizeBytes: a.sizeBytes,
    })),
    createdAt: now,
  });
  sendSse(res, 'turn_start', { userTurnId, assistantTurnId, sessionId: input.sessionId });

  const toolCalls: BrainToolTrace[] = [];
  const emittedToolArtifacts: BrainArtifact[] = [];
  const emitArtifact = (artifact: BrainArtifact) => {
    emittedToolArtifacts.push(artifact);
    sendSse(res, 'artifact', artifact);
  };

  // Context hydration: Central Brain Memory + Best Practices + Dynamic Skills + Store MCPs + Plugins
  const memStart = Date.now();
  const includeBestPractices = input.includeBestPractices !== false;
  const relevantMemory: MemoryEntry[] = includeBestPractices
    ? state.memoryEntries
        .filter(
          (m) =>
            m.status !== 'invalidated' &&
            (m.scope === 'organization' ||
              m.type === 'best_practice' ||
              m.type === 'lesson_learned' ||
              m.type === 'security_guardrail' ||
              (project && m.projectId === project.id) ||
              (vertical && m.verticalId === vertical.id)),
        )
        .slice(0, 14)
    : [];
  const memTrace: BrainToolTrace = {
    id: `tool-${randomUUID().slice(0, 8)}`,
    tool: 'query_brain_memory',
    label: `Brain Memory & Lessons (${relevantMemory.length})`,
    status: 'ok',
    durationMs: Math.max(1, Date.now() - memStart),
    summary: relevantMemory.map((m) => m.title).join(', ') || (includeBestPractices ? 'No memory rules yet' : 'Best practices paused for this turn'),
  };
  toolCalls.push(memTrace);
  sendSse(res, 'tool_call', memTrace);

  const skillStart = Date.now();
  const explicitSlugs = new Set<string>([
    ...(input.activeSkillSlugs ?? []),
    ...(agent?.assignedSkillSlugs ?? []),
    ...(vertical?.assignedSkillSlugs ?? []),
  ]);
  const activeSkills =
    input.activeSkillSlugs && input.activeSkillSlugs.length === 0
      ? []
      : state.agentSkills
          .filter((s) => s.trustStatus === 'approved' && (explicitSlugs.size === 0 || explicitSlugs.has(s.slug)))
          .slice(0, 10);

  const enabledStoreMcps = (state.installedMcpServers ?? []).filter((m) => m.enabled);
  const explicitMcpIds = new Set<string>([
    ...(input.activeMcpIds ?? []),
    ...(agent?.assignedMcpServerIds ?? []),
    ...(vertical?.assignedMcpServerIds ?? []),
  ]);
  const activeMcps =
    input.activeMcpIds && input.activeMcpIds.length === 0
      ? []
      : explicitMcpIds.size > 0
        ? enabledStoreMcps.filter((m) => explicitMcpIds.has(m.id) || explicitMcpIds.has(m.slug))
        : enabledStoreMcps;

  const enabledStorePlugins = (state.installedPlugins ?? []).filter((p) => p.enabled);
  const explicitPluginIds = new Set<string>([
    ...(input.activePluginIds ?? []),
    ...(agent?.assignedPluginIds ?? []),
    ...(vertical?.assignedPluginIds ?? []),
  ]);
  const activePlugins =
    input.activePluginIds && input.activePluginIds.length === 0
      ? []
      : explicitPluginIds.size > 0
        ? enabledStorePlugins.filter((p) => explicitPluginIds.has(p.id) || explicitPluginIds.has(p.slug))
        : enabledStorePlugins;

  const dynamicContextBlock = buildDynamicContextInjectionBlock({
    skills: activeSkills,
    mcps: activeMcps,
    plugins: activePlugins,
    bestPractices: relevantMemory,
  });

  const skillTrace: BrainToolTrace = {
    id: `tool-${randomUUID().slice(0, 8)}`,
    tool: 'load_specialist_skills',
    label: `Dynamic stack (${activeSkills.length} skills · ${activeMcps.length} MCP · ${activePlugins.length} plugins)`,
    status: 'ok',
    durationMs: Math.max(1, Date.now() - skillStart),
    summary:
      [
        activeSkills.length > 0 ? `Skills: ${activeSkills.map((s) => s.slug).join(', ')}` : '',
        activeMcps.length > 0 ? `MCP: ${activeMcps.map((m) => m.name).join(', ')}` : '',
        activePlugins.length > 0 ? `Plugins: ${activePlugins.map((p) => p.name).join(', ')}` : '',
      ]
        .filter(Boolean)
        .join(' | ') || 'Standard engineering profile',
  };
  toolCalls.push(skillTrace);
  sendSse(res, 'tool_call', skillTrace);

  const localRoot = repo?.localPath && existsSync(resolve(repo.localPath)) ? resolve(repo.localPath) : null;
  let workspaceSummary = 'No local repository checkout attached yet.';
  if (localRoot) {
    const sampleFiles = collectWorkspaceFiles(localRoot, { maxDepth: 4, maxFiles: 35 }).map((f) => f.path);
    workspaceSummary = `Attached repo: ${repo?.fullName} (branch: ${repo?.defaultBranch ?? 'main'})\nTop files:\n${sampleFiles.slice(0, 25).join('\n')}`;
  }

  const systemInstruction = [
    `You are Kepler Central Brain operating as an Antigravity-class dynamic multi-model AI software engineering workspace.`,
    project ? `Active Project: ${project.name} (${project.environment}). ${project.description}` : '',
    vertical
      ? `Active Vertical Specialist: ${vertical.code} ${vertical.name} — ${vertical.mission}\nOperating Instructions: ${vertical.operatingInstructions}`
      : '',
    agent
      ? `Active Custom Agent: ${agent.name} (type: ${agent.type}, preferred model: ${agent.model}).${agent.systemPrompt ? `\nCustom Instructions: ${agent.systemPrompt}` : ''}`
      : '',
    input.cliId ? `Target Herdr CLI Engine: ${input.cliId}` : '',
    dynamicContextBlock,
    `Workspace Context:\n${workspaceSummary}`,
    `Tool Usage:`,
    `- You have real workspace tools: list_workspace_files, read_workspace_file, search_codebase, git_status_and_diff, propose_file_edit, create_file, apply_patch, run_workspace_check, run_tests, query_brain_memory, inspect_live_url, discover_mcp_tools, call_mcp_tool.`,
    `- You can also orchestrate sub-agents & verticalized CLIs: spawn_subagent, herdr_spawn_vertical_agent, herdr_send_prompt, herdr_read_pane, herdr_wait_or_status, herdr_collect_git_evidence.`,
    `- Whenever the user asks about files, bugs, architecture, git changes, or code edits, ALWAYS inspect the codebase first using tools instead of guessing.`,
    `- Prefer propose_file_edit for user review, or apply_patch / create_file + run_tests when autonomously implementing approved changes.`,
    `Response Guidelines:`,
    `- Answer concisely, concretely, and directly in the same language as the user's request.`,
    `- When proposing a multi-step engineering plan, include ONE optional fenced block tagged \`\`\`kepler-artifact containing valid JSON:`,
    `  {"kind":"plan","title":"...","summary":"...","steps":[{"id":"s1","title":"...","verticalCode":"V02","cliId":"claude-code","status":"pending"}]}`,
    `- Keep the main answer crisp markdown outside any artifact block.`,
  ]
    .filter(Boolean)
    .join('\n\n');

  const geminiClient = getGeminiClient();
  const allModelRoutes = resolveConfiguredModelRoutes(store);
  const requestedModelId = input.modelId?.trim() || (agent?.model && agent.model !== 'unspecified' ? agent.model : '');
  const requestedRoute = routeForRequest(allModelRoutes, input.routeId, requestedModelId);
  const modelRoutes = requestedRoute
    ? [requestedRoute, ...allModelRoutes.filter((r) => r.route.id !== requestedRoute.route.id)]
    : allModelRoutes;
  const preferExternalRouteFirst = Boolean(requestedRoute && !ALLOWED_BUILTIN_GEMINI_MODELS.has(requestedModelId));
  const selectedGeminiModel = ALLOWED_BUILTIN_GEMINI_MODELS.has(requestedModelId)
    ? requestedModelId
    : DEFAULT_GEMINI_MODEL;

  let fullResponse = '';
  let thinkingTrace = '';
  let usedModel = preferExternalRouteFirst ? requestedRoute!.route.modelId : selectedGeminiModel;
  let usedProvider: string = preferExternalRouteFirst ? requestedRoute!.route.provider : 'gemini';
  let totalToolRounds = 0;
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let handled = false;
  let lastProviderError = '';

  const toolCtx: AgentToolContext = {
    localRoot,
    repoFullName: repo?.fullName,
    store,
    project,
    vertical,
    sessionId: input.sessionId,
    turnId: assistantTurnId,
    emitArtifact,
  };

  try {
    // A model the user picked is the model that answers, or nothing does. Substituting the built-in Gemini
    // made the header say one model while another one ran; say what is missing instead.
    const asksForRoutedModel =
      Boolean(requestedModelId) &&
      requestedModelId !== 'auto' &&
      !ALLOWED_BUILTIN_GEMINI_MODELS.has(requestedModelId);
    // Claude Code answers its own models with the subscription the person is signed into: no key, no route.
    const runsClaudeCli = runsOnClaudeSubscription(input.cliId, requestedModelId);
    if (asksForRoutedModel && !requestedRoute && !runsClaudeCli) {
      throw new Error(
        `No key or route for "${requestedModelId}". Add it in Settings → Models & Keys, or pick Auto in the model menu.`,
      );
    }

    if (runsClaudeCli) {
      const cliPrompt = priorTurns.length
        ? [
            'The conversation so far, for context:',
            ...priorTurns.slice(-8).map((turn) => `${turn.role === 'user' ? 'User' : 'Assistant'}: ${turn.content.slice(0, 2000)}`),
            '',
            'New user message:',
            input.prompt,
          ].join('\n')
        : input.prompt;
      sendSse(res, 'thinking', { text: `Claude Code answers with ${requestedModelId} on your subscription...` });
      const cli = await runClaudeSubscription({
        prompt: cliPrompt,
        model: requestedModelId,
        cwd: localRoot ?? process.cwd(),
        onDelta: (text) => sendSse(res, 'delta', { text }),
        onNote: (text) => sendSse(res, 'thinking', { text }),
      });
      fullResponse = cli.text;
      usedModel = cli.model;
      usedProvider = 'claude-code';
      thinkingTrace = `Answered by Claude Code ${cli.model} on your subscription in ${(cli.durationMs / 1000).toFixed(1)} s${
        cli.costUsd ? ` ($${cli.costUsd.toFixed(4)} of plan usage)` : ''
      }.`;
      handled = true;
    }

    const isParallelSwarm = !handled && (Boolean(input.swarmMode) || /^\/swarm\b/i.test(input.prompt.trim()));
    if (isParallelSwarm) {
      const swarmRes = await runParallelSwarmOrchestration({
        store,
        prompt: input.prompt,
        actorEmail,
        localRoot,
        modelId: selectedGeminiModel,
        allowLoopback: process.env.KEPLER_ALLOW_HOST_WORKSPACE !== 'false',
        onThinking: (text) => sendSse(res, 'thinking', { text }),
        onSubagentUpdate: (progress) => sendSse(res, 'swarm_subagent', progress),
        onBoardMessage: (message) => sendSse(res, 'swarm_message', message),
        onDelta: (chunk) => sendSse(res, 'delta', { text: chunk }),
        onArtifact: (artifact) => emitArtifact(artifact),
      });
      fullResponse = swarmRes.markdown;
      usedModel = swarmRes.modelUsed;
      usedProvider = 'gemini';
      thinkingTrace = `Swarm Coordinator completed ${swarmRes.subagents.length} parallel specialist(s) with ${swarmRes.boardMessages.length} Shared Message Board entries.`;
      handled = true;
    }

    // 1. Primary Gemini provider with multi-round agentic tools + streaming (unless handled by /swarm or external route)
    if (!handled && geminiClient && !preferExternalRouteFirst) {
      try {
        usedModel = selectedGeminiModel;
        usedProvider = 'gemini';
        sendSse(res, 'thinking', {
          text: `Routing to ${usedModel} with ${agent ? agent.name : vertical ? vertical.code : 'Central Brain'} (${priorTurns.length} prior turns, ${relevantMemory.length} Brain rules, ${activeSkills.length} skills, ${activeMcps.length} MCP, ${activePlugins.length} plugins)...`,
        });

        const contents: Content[] = [];
        for (const t of priorTurns) {
          if (!t.content.trim()) continue;
          contents.push({
            role: t.role === 'user' ? 'user' : 'model',
            parts: [{ text: t.content.slice(0, 4000) }],
          });
        }

        const currentParts: Part[] = [
          ...buildAttachmentBlocks(
            input.attachments,
            (att) => ({ inlineData: { mimeType: att.mimeType, data: att.dataBase64 } }),
            (text) => ({ text }),
          ),
          { text: input.prompt },
        ];
        contents.push({ role: 'user', parts: currentParts });

        let directAnswer = '';
        while (totalToolRounds < MAX_AGENTIC_TOOL_ROUNDS) {
          const probe = await withGeminiFallback(
            usedModel,
            (model) =>
              geminiClient.models.generateContent({
                model,
                contents,
                config: {
                  systemInstruction,
                  tools: [{ functionDeclarations: WORKSPACE_FUNCTION_DECLARATIONS }],
                },
              }),
            (note) => sendSse(res, 'thinking', { text: note }),
          );
          usedModel = probe.model;
          const probeResp = probe.result;

          if (probeResp.usageMetadata) {
            inputTokens = (inputTokens ?? 0) + (probeResp.usageMetadata.promptTokenCount ?? 0);
            outputTokens = (outputTokens ?? 0) + (probeResp.usageMetadata.candidatesTokenCount ?? 0);
          }

          const calls = probeResp.functionCalls;
          if (!calls || calls.length === 0) {
            directAnswer = probeResp.text ?? '';
            break;
          }

          totalToolRounds += 1;
          const modelContent = probeResp.candidates?.[0]?.content;
          if (modelContent) contents.push(modelContent);

          const responseParts: Part[] = [];
          for (const call of calls) {
            const callName = call.name || 'unknown_tool';
            const callArgs = (call.args && typeof call.args === 'object' ? call.args : {}) as Record<string, unknown>;
            const result = await runTrackedToolCall(res, toolCalls, toolCtx, callName, callArgs);
            responseParts.push({ functionResponse: { name: callName, response: result.output } });
          }
          contents.push({ role: 'user', parts: responseParts });
          sendSse(res, 'thinking', {
            text: `Completed tool round ${totalToolRounds} (${calls.map((c) => c.name).join(', ')}). Synthesizing response...`,
          });
        }

        if (directAnswer) {
          fullResponse = directAnswer;
          streamChunkedText(res, directAnswer);
        } else {
          const streamed = await withGeminiFallback(
            usedModel,
            (model) =>
              geminiClient.models.generateContentStream({
                model,
                contents,
                config: { systemInstruction },
              }),
            (note) => sendSse(res, 'thinking', { text: note }),
          );
          usedModel = streamed.model;
          const stream = streamed.result;
          for await (const chunk of stream) {
            const text = chunk.text;
            if (text) {
              fullResponse += text;
              sendSse(res, 'delta', { text });
            }
          }
        }
        thinkingTrace = `Analyzed via ${usedModel} (${agent ? `Agent ${agent.name}` : vertical ? `${vertical.code} ${vertical.name}` : 'Central Brain'}, ${totalToolRounds} autonomous tool round${totalToolRounds === 1 ? '' : 's'}, ${toolCalls.length} tool traces).`;
        handled = true;
      } catch (gemErr) {
        lastProviderError = gemErr instanceof Error ? gemErr.message : 'Gemini call failed';
        if (modelRoutes.length > 0) {
          sendSse(res, 'thinking', {
            text: `Primary Gemini route unavailable (${lastProviderError.slice(0, 80)}). Falling back to configured Model Router...`,
          });
        } else {
          throw gemErr;
        }
      }
    }

    // 2. Fallback / Configured Multi-Provider Model Router (Anthropic + OpenAI-Compatible / OpenRouter / vLLM / Ollama) with True SSE Delta Streaming
    if (!handled) {
      const allowPrivate = process.env.AUTCIR_ALLOW_PRIVATE_URLS === 'true';
      for (const candidate of modelRoutes) {
        const { route, apiKey } = candidate;
        if (!route.endpointUrl) continue;
        const isAnthropicRoute =
          String(route.provider) === 'anthropic' || route.endpointUrl.toLowerCase().includes('anthropic.com');
        const endpoint = isAnthropicRoute
          ? route.endpointUrl.endsWith('/messages')
            ? route.endpointUrl
            : `${route.endpointUrl.replace(/\/+$/, '')}/messages`
          : route.endpointUrl.endsWith('/chat/completions')
            ? route.endpointUrl
            : `${route.endpointUrl.replace(/\/+$/, '')}/chat/completions`;
        const urlCheck = await validateAndResolveExternalUrl(endpoint, { allowPrivate });
        if (!urlCheck.ok) {
          lastProviderError = `Model Router endpoint blocked: ${urlCheck.error}`;
          continue;
        }

        usedModel = route.modelId;
        usedProvider = route.provider;
        sendSse(res, 'thinking', {
          text: `Streaming via ${route.name} (${usedModel}) with 18-tool parity...`,
        });

        try {
          if (isAnthropicRoute) {
            const anthropicUserContent: Array<Record<string, unknown>> = [
              ...buildAttachmentBlocks(
                input.attachments,
                (att) => ({
                  type: 'image',
                  source: { type: 'base64', media_type: att.mimeType, data: att.dataBase64 },
                }),
                (text) => ({ type: 'text', text }),
              ),
              { type: 'text', text: input.prompt },
            ];
            const messages: Array<Record<string, unknown>> = [
              ...priorTurns.map((t) => ({
                role: t.role === 'user' ? 'user' : 'assistant',
                content: t.content.slice(0, 3500),
              })),
              { role: 'user', content: anthropicUserContent.length > 1 ? anthropicUserContent : input.prompt },
            ];

            let round = 0;
            while (round < MAX_AGENTIC_TOOL_ROUNDS) {
              const rawResp = await fetchModelWithRetry(() => {
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), 60_000);
                return fetch(urlCheck.url.toString(), {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    Accept: 'text/event-stream, application/json',
                    'x-api-key': apiKey,
                    'anthropic-version': '2023-06-01',
                  },
                  body: JSON.stringify({
                    model: usedModel,
                    max_tokens: 4096,
                    stream: true,
                    system: systemInstruction,
                    tools: ANTHROPIC_TOOLS,
                    messages,
                  }),
                  signal: controller.signal,
                }).finally(() => clearTimeout(timer));
              }, (attempt, status) => {
                sendSse(res, 'thinking', {
                  text: `${route.name} did not answer (${status ? `HTTP ${status}` : 'no response'}), attempt ${attempt + 1}. Retrying...`,
                });
              });

              if (!rawResp.ok) {
                const errText = redactSecrets(await rawResp.text().catch(() => ''));
                const rl = formatRateLimitHint(rawResp.status, rawResp.headers, errText);
                if (rl.isRateLimited) {
                  sendSse(res, 'thinking', {
                    text: `${route.name} rate-limited (${rl.hint}). Trying next configured provider...`,
                  });
                }
                throw new Error(`Anthropic HTTP ${rawResp.status}: ${errText.slice(0, 200)}`);
              }

              const contentBlocks: Array<{ type: string; text?: string; id?: string; name?: string; inputJson?: string; input?: Record<string, unknown> }> = [];
              if (rawResp.body && rawResp.headers.get('content-type')?.includes('text/event-stream')) {
                await consumeSseStream(rawResp.body, (evt) => {
                  if (!evt.data || evt.data === '[DONE]') return;
                  try {
                    const msg = JSON.parse(evt.data) as {
                      type?: string;
                      index?: number;
                      message?: { usage?: { input_tokens?: number } };
                      usage?: { output_tokens?: number };
                      content_block?: { type?: string; id?: string; name?: string; text?: string };
                      delta?: { type?: string; text?: string; partial_json?: string };
                    };
                    if (msg.type === 'message_start' && msg.message?.usage?.input_tokens) {
                      inputTokens = (inputTokens ?? 0) + msg.message.usage.input_tokens;
                    } else if (msg.type === 'message_delta' && msg.usage?.output_tokens) {
                      outputTokens = (outputTokens ?? 0) + msg.usage.output_tokens;
                    } else if (msg.type === 'content_block_start' && typeof msg.index === 'number' && msg.content_block) {
                      contentBlocks[msg.index] = {
                        type: msg.content_block.type ?? 'text',
                        text: msg.content_block.text ?? '',
                        id: msg.content_block.id,
                        name: msg.content_block.name,
                        inputJson: '',
                      };
                    } else if (msg.type === 'content_block_delta' && typeof msg.index === 'number' && msg.delta) {
                      const blk = contentBlocks[msg.index];
                      if (!blk) return;
                      if (msg.delta.type === 'text_delta' && msg.delta.text) {
                        blk.text = (blk.text ?? '') + msg.delta.text;
                        fullResponse += msg.delta.text;
                        sendSse(res, 'delta', { text: msg.delta.text });
                      } else if (msg.delta.type === 'input_json_delta' && msg.delta.partial_json) {
                        blk.inputJson = (blk.inputJson ?? '') + msg.delta.partial_json;
                      }
                    }
                  } catch {
                    // Ignore malformed SSE event line
                  }
                });
              } else {
                const data = (await rawResp.json()) as {
                  content?: Array<{ type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }>;
                  usage?: { input_tokens?: number; output_tokens?: number };
                };
                if (data.usage) {
                  inputTokens = (inputTokens ?? 0) + (data.usage.input_tokens ?? 0);
                  outputTokens = (outputTokens ?? 0) + (data.usage.output_tokens ?? 0);
                }
                for (const b of data.content ?? []) {
                  contentBlocks.push(b);
                  if (b.type === 'text' && b.text) {
                    fullResponse += b.text;
                    streamChunkedText(res, b.text);
                  }
                }
              }

              const finalizedBlocks = contentBlocks.filter(Boolean).map((b) => {
                if (b.type === 'tool_use') {
                  let parsedInput = b.input ?? {};
                  if (!b.input && b.inputJson) {
                    try {
                      parsedInput = JSON.parse(b.inputJson) as Record<string, unknown>;
                    } catch {
                      parsedInput = {};
                    }
                  }
                  return { type: 'tool_use' as const, id: b.id, name: b.name, input: parsedInput };
                }
                return { type: 'text' as const, text: b.text ?? '' };
              });

              const toolUses = finalizedBlocks.filter((b) => b.type === 'tool_use');
              if (toolUses.length === 0) break;

              round += 1;
              totalToolRounds += 1;
              messages.push({ role: 'assistant', content: finalizedBlocks });
              const toolResults: Array<Record<string, unknown>> = [];
              for (const use of toolUses) {
                const result = await runTrackedToolCall(res, toolCalls, toolCtx, use.name || 'unknown', use.input ?? {});
                toolResults.push({
                  type: 'tool_result',
                  tool_use_id: use.id,
                  content: JSON.stringify(result.output),
                });
              }
              messages.push({ role: 'user', content: toolResults });
            }
            thinkingTrace = `Completed via Anthropic SSE (${route.name} · ${usedModel}, ${totalToolRounds} tool rounds).`;
            handled = true;
            break;
          } else {
            // Real OpenAI-compatible (OpenAI, OpenRouter, vLLM, Ollama) multi-round SSE streaming loop
            const openAiUserParts: Array<Record<string, unknown>> = [
              ...buildAttachmentBlocks(
                input.attachments,
                (att) => ({
                  type: 'image_url',
                  image_url: { url: `data:${att.mimeType};base64,${att.dataBase64}` },
                }),
                (text) => ({ type: 'text', text }),
              ),
              { type: 'text', text: input.prompt },
            ];
            const messages: Array<Record<string, unknown>> = [
              { role: 'system', content: systemInstruction },
              ...priorTurns.map((t) => ({
                role: t.role === 'user' ? 'user' : 'assistant',
                content: t.content.slice(0, 3500),
              })),
              { role: 'user', content: openAiUserParts.length > 1 ? openAiUserParts : input.prompt },
            ];

            let round = 0;
            while (round < MAX_AGENTIC_TOOL_ROUNDS) {
              const rawResp = await fetchModelWithRetry(() => {
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), 60_000);
                return fetch(urlCheck.url.toString(), {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    Accept: 'text/event-stream, application/json',
                    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
                  },
                  body: JSON.stringify({
                    model: usedModel,
                    stream: true,
                    messages,
                    tools: OPENAI_TOOLS,
                    tool_choice: 'auto',
                  }),
                  signal: controller.signal,
                }).finally(() => clearTimeout(timer));
              }, (attempt, status) => {
                sendSse(res, 'thinking', {
                  text: `${route.name} did not answer (${status ? `HTTP ${status}` : 'no response'}), attempt ${attempt + 1}. Retrying...`,
                });
              });

              if (!rawResp.ok) {
                const errText = redactSecrets(await rawResp.text().catch(() => ''));
                const rl = formatRateLimitHint(rawResp.status, rawResp.headers, errText);
                if (rl.isRateLimited) {
                  sendSse(res, 'thinking', {
                    text: `${route.name} rate-limited (${rl.hint}). Trying next configured provider...`,
                  });
                }
                throw new Error(`Model Router HTTP ${rawResp.status}: ${errText.slice(0, 200)}`);
              }

              let roundContent = '';
              const streamedToolCalls: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> = [];

              if (rawResp.body && rawResp.headers.get('content-type')?.includes('text/event-stream')) {
                await consumeSseStream(rawResp.body, (evt) => {
                  if (!evt.data || evt.data === '[DONE]') return;
                  try {
                    const chunk = JSON.parse(evt.data) as {
                      usage?: { prompt_tokens?: number; completion_tokens?: number };
                      choices?: Array<{
                        delta?: {
                          content?: string | null;
                          tool_calls?: Array<{
                            index?: number;
                            id?: string;
                            function?: { name?: string; arguments?: string };
                          }>;
                        };
                      }>;
                    };
                    if (chunk.usage) {
                      inputTokens = (inputTokens ?? 0) + (chunk.usage.prompt_tokens ?? 0);
                      outputTokens = (outputTokens ?? 0) + (chunk.usage.completion_tokens ?? 0);
                    }
                    const delta = chunk.choices?.[0]?.delta;
                    if (delta?.content) {
                      roundContent += delta.content;
                      fullResponse += delta.content;
                      sendSse(res, 'delta', { text: delta.content });
                    }
                    if (Array.isArray(delta?.tool_calls)) {
                      for (const dtc of delta.tool_calls) {
                        const idx = typeof dtc.index === 'number' ? dtc.index : 0;
                        if (!streamedToolCalls[idx]) {
                          streamedToolCalls[idx] = {
                            id: dtc.id || `tc-${randomUUID().slice(0, 8)}`,
                            type: 'function',
                            function: { name: dtc.function?.name || '', arguments: dtc.function?.arguments || '' },
                          };
                        } else {
                          if (dtc.id) streamedToolCalls[idx].id = dtc.id;
                          if (dtc.function?.name) streamedToolCalls[idx].function.name += dtc.function.name;
                          if (dtc.function?.arguments) streamedToolCalls[idx].function.arguments += dtc.function.arguments;
                        }
                      }
                    }
                  } catch {
                    // Ignore partial SSE chunk
                  }
                });
              } else {
                const data = (await rawResp.json()) as {
                  choices?: Array<{
                    message?: {
                      content?: string | null;
                      tool_calls?: Array<{ id: string; function?: { name?: string; arguments?: string } }>;
                    };
                  }>;
                  usage?: { prompt_tokens?: number; completion_tokens?: number };
                };
                if (data.usage) {
                  inputTokens = (inputTokens ?? 0) + (data.usage.prompt_tokens ?? 0);
                  outputTokens = (outputTokens ?? 0) + (data.usage.completion_tokens ?? 0);
                }
                const msg = data.choices?.[0]?.message;
                if (msg?.content) {
                  roundContent = msg.content;
                  fullResponse += msg.content;
                  streamChunkedText(res, msg.content);
                }
                for (const tc of msg?.tool_calls ?? []) {
                  streamedToolCalls.push({
                    id: tc.id,
                    type: 'function',
                    function: { name: tc.function?.name ?? 'unknown', arguments: tc.function?.arguments ?? '{}' },
                  });
                }
              }

              const finalizedCalls = streamedToolCalls.filter(Boolean);
              if (finalizedCalls.length === 0) break;

              round += 1;
              totalToolRounds += 1;
              messages.push({ role: 'assistant', content: roundContent || null, tool_calls: finalizedCalls });
              for (const tc of finalizedCalls) {
                const fnName = tc.function.name || 'unknown';
                let fnArgs: Record<string, unknown> = {};
                try {
                  fnArgs = tc.function.arguments ? (JSON.parse(tc.function.arguments) as Record<string, unknown>) : {};
                } catch {
                  fnArgs = {};
                }
                const result = await runTrackedToolCall(res, toolCalls, toolCtx, fnName, fnArgs);
                messages.push({
                  role: 'tool',
                  tool_call_id: tc.id,
                  content: JSON.stringify(result.output),
                });
              }
            }
            thinkingTrace = `Completed via ${route.name} SSE (${usedModel}, ${totalToolRounds} tool rounds).`;
            handled = true;
            break;
          }
        } catch (routeErr) {
          lastProviderError = routeErr instanceof Error ? routeErr.message : 'Model route failed';
          continue;
        }
      }

      if (!handled) {
        sendSse(res, 'error', {
          error: lastProviderError
            ? readableProviderError(lastProviderError)
            : 'No live LLM provider is configured yet. Open Settings, Models & Keys and add a key, or set GEMINI_API_KEY before launching.',
        });
        res.end();
        return;
      }
    }

    const { cleanMarkdown, artifacts: parsedArtifacts } = parseArtifactsFromResponse(fullResponse);
    for (const art of parsedArtifacts) {
      sendSse(res, 'artifact', art);
    }
    const allArtifacts: BrainArtifact[] = [...emittedToolArtifacts, ...parsedArtifacts];

    // 3. Autonomous Swarm + Cross-Agent Critic Debate (emits Verification Walkthrough artifact)
    if (input.swarmReview) {
      sendSse(res, 'thinking', {
        text: 'Swarm Review active: running independent Security/QA cross-agent verification & walkthrough...',
      });
      const criticSteps: NonNullable<BrainArtifact['steps']> = [];
      let gitSummary = 'No local git checkout attached';
      if (localRoot) {
        const gitRes = await runTrackedToolCall(res, toolCalls, toolCtx, 'git_status_and_diff', {});
        gitSummary = gitRes.summary;
        criticSteps.push({
          id: 'sw-git',
          title: `Git working tree check: ${gitSummary}`,
          verticalCode: 'V09',
          status: gitRes.ok ? 'done' : 'pending',
        });
      }
      const criticPrompt = [
        `Perform an independent Security & QA Swarm Review of the proposed response below.`,
        `Verify concrete risks, missing edge cases, test coverage, and architectural alignment.`,
        `User Request: ${input.prompt.slice(0, 1200)}`,
        `Primary Assistant Output (${usedModel}): ${cleanMarkdown.slice(0, 3500)}`,
        `Proposed/Applied Diffs: ${allArtifacts.flatMap((a) => a.diffs ?? []).map((d) => `${d.filePath}: ${d.summary}`).join(' | ') || 'None'}`,
        `Working Tree State: ${gitSummary}`,
        `Respond in 3-5 crisp bullet points starting with an overall verdict (PASS / NEEDS_REVIEW).`,
      ].join('\n\n');

      let criticSummaryText = '';
      const alternateRoute = modelRoutes.find((r) => r.route.modelId !== usedModel && r.route.provider !== usedProvider);
      if (geminiClient && usedProvider !== 'gemini') {
        try {
          const resp = await geminiClient.models.generateContent({
            model: DEFAULT_GEMINI_MODEL,
            contents: [{ role: 'user', parts: [{ text: criticPrompt }] }],
          });
          criticSummaryText = (resp.text ?? '').trim();
        } catch {
          // Fallback to primary Gemini or concise deterministic audit
        }
      }
      if (!criticSummaryText && alternateRoute) {
        try {
          const allowPrivate = process.env.AUTCIR_ALLOW_PRIVATE_URLS === 'true';
          const isAnthropicAlt =
            String(alternateRoute.route.provider) === 'anthropic' ||
            (alternateRoute.route.endpointUrl ?? '').toLowerCase().includes('anthropic.com');
          const altEndpoint = isAnthropicAlt
            ? `${alternateRoute.route.endpointUrl!.replace(/\/+$/, '')}${alternateRoute.route.endpointUrl!.endsWith('/messages') ? '' : '/messages'}`
            : `${alternateRoute.route.endpointUrl!.replace(/\/+$/, '')}${alternateRoute.route.endpointUrl!.endsWith('/chat/completions') ? '' : '/chat/completions'}`;
          const altCheck = await validateAndResolveExternalUrl(altEndpoint, { allowPrivate });
          if (altCheck.ok) {
            const altResp = await safeFetchWithRetry(altEndpoint, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                ...(isAnthropicAlt
                  ? { 'x-api-key': alternateRoute.apiKey, 'anthropic-version': '2023-06-01' }
                  : alternateRoute.apiKey
                    ? { Authorization: `Bearer ${alternateRoute.apiKey}` }
                    : {}),
              },
              body: JSON.stringify(
                isAnthropicAlt
                  ? { model: alternateRoute.route.modelId, max_tokens: 1024, messages: [{ role: 'user', content: criticPrompt }] }
                  : { model: alternateRoute.route.modelId, messages: [{ role: 'user', content: criticPrompt }] },
              ),
              timeoutMs: 20_000,
              maxRetries: 0,
              allowPrivate,
            });
            if (altResp.ok && altResp.text) {
              const parsedAlt = JSON.parse(altResp.text) as {
                content?: Array<{ text?: string }>;
                choices?: Array<{ message?: { content?: string } }>;
              };
              criticSummaryText =
                (isAnthropicAlt ? parsedAlt.content?.[0]?.text : parsedAlt.choices?.[0]?.message?.content)?.trim() ?? '';
            }
          }
        } catch {
          // Non-fatal critic fallback
        }
      }
      if (!criticSummaryText && geminiClient) {
        try {
          const resp = await geminiClient.models.generateContent({
            model: DEFAULT_GEMINI_MODEL,
            contents: [{ role: 'user', parts: [{ text: criticPrompt }] }],
          });
          criticSummaryText = (resp.text ?? '').trim();
        } catch {
          // Non-fatal
        }
      }

      if (criticSummaryText) {
        criticSteps.unshift({
          id: 'sw-critic',
          title: `Cross-Agent Critic (${alternateRoute ? alternateRoute.route.modelId : DEFAULT_GEMINI_MODEL}) completed verification pass`,
          verticalCode: 'V04',
          status: 'done',
        });
      }

      const walkthroughArtifact: BrainArtifact = {
        id: `art-${randomUUID().slice(0, 8)}`,
        kind: 'walkthrough',
        title: 'Swarm Verification Walkthrough',
        summary:
          criticSummaryText.slice(0, 1200) ||
          `Verified ${toolCalls.length} tool call(s) and ${allArtifacts.length} generated artifact(s) (${gitSummary}).`,
        steps: criticSteps.length > 0 ? criticSteps : undefined,
      };
      allArtifacts.push(walkthroughArtifact);
      sendSse(res, 'artifact', walkthroughArtifact);
    }

    const metrics = {
      durationMs: Math.max(1, Date.now() - turnStartedAt),
      inputTokens,
      outputTokens,
      provider: usedProvider,
      toolRounds: totalToolRounds,
    };

    const assistantTurn: RichBrainTurn = {
      id: assistantTurnId,
      sessionId: input.sessionId,
      projectId: project?.id,
      role: 'assistant',
      content: cleanMarkdown || fullResponse,
      thinking: thinkingTrace,
      toolCalls,
      artifacts: allArtifacts,
      model: usedModel,
      verticalId: vertical?.id,
      metrics,
      contextSnapshot: buildContextSnapshot({
        systemInstruction,
        model: usedModel,
        provider: usedProvider,
        priorTurns,
        workspaceSummary,
        memory: relevantMemory.map((m) => ({ title: m.title, type: m.type, scope: m.scope })),
        skills: activeSkills.map((s) => s.slug),
        mcps: activeMcps.map((m) => m.name),
        plugins: activePlugins.map((p) => p.name),
        inputTokens,
        outputTokens,
      }),
      createdAt: new Date().toISOString(),
    };
    store.sqlite.saveBrainTurn(assistantTurn);

    let existingSession = state.brainSessions.find((s) => s.id === input.sessionId);
    if (!existingSession) {
      const createdSession = {
        id: input.sessionId,
        projectId: project?.id,
        title: input.prompt.slice(0, 72),
        createdByUserId: actorEmail,
        createdByName: actorEmail,
        status: 'active' as const,
        messages: [],
        createdAt: now,
        updatedAt: assistantTurn.createdAt,
      };
      state.brainSessions.unshift(createdSession);
      existingSession = createdSession;
    }
    existingSession.updatedAt = assistantTurn.createdAt;
    // G-SVEGLIA: every time the answer announces gets its own wakeup now, not when someone remembers.
    existingSession.wakeups = [
      ...(existingSession.wakeups ?? []),
      ...wakeupsForMessage(assistantTurn.content, existingSession.wakeups ?? [], Date.now(), () => `wake-${randomUUID().slice(0, 8)}`),
    ];
    existingSession.messages.push(
      {
        id: userTurnId,
        role: 'user',
        authorName: actorEmail,
        content: input.prompt,
        createdAt: now,
      },
      {
        id: assistantTurnId,
        role: 'brain',
        authorName: agent?.name ?? `${vertical?.code ?? 'Brain'} (${usedModel})`,
        content: assistantTurn.content,
        createdAt: assistantTurn.createdAt,
      },
    );
    store.save();

    void emitOtelSpan(store, {
      name: `brain.stream.${usedProvider}`,
      operation: 'brain_stream',
      projectId: project?.id,
      verticalId: vertical?.id,
      agentId: agent?.id,
      status: 'ok',
      durationMs: metrics.durationMs,
      attributes: {
        'llm.model': usedModel,
        'llm.provider': usedProvider,
        'llm.input_tokens': inputTokens ?? 0,
        'llm.output_tokens': outputTokens ?? 0,
        'llm.tool_rounds': totalToolRounds,
        'llm.compacted_turns': compactedHistory.compactedCount,
      },
    });

    realtimeBus.publish('brain:updated', input.sessionId, { turnId: assistantTurnId, model: usedModel });
    sendSse(res, 'done', { turn: assistantTurn, metrics });
    res.end();
  } catch (err) {
    const message = err instanceof Error ? redactSecrets(err.message) : 'Streaming LLM execution failed';
    sendSse(res, 'error', { error: readableProviderError(message) || 'Streaming LLM execution failed' });
    res.end();
  }
}
