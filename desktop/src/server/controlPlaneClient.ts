import { controlPlaneConfig, getDesktopToken, resetControlPlaneTokenCache, type ControlPlaneConfig } from './controlPlane';
import type { ChatOptions, Project, Task } from '../shared/commandCenter';

// Local response types for control plane API
interface RunResponse {
  id: string;
  project_id: string;
  goal: string;
  status: string;
  current_round: number;
  team_version_id: string | null;
  budget_reserved_cents: number;
  created_at: string;
  updated_at: string;
}

interface DispatchResponse {
  run_id: string;
  tasks: Array<{
    task_id: string;
    title: string;
    agent: string;
  }>;
}

const CONNECT_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 60_000;
// The first index of a large repository; later ones answer at once when the commit is unchanged.
const INDEX_TIMEOUT_MS = 240_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface StreamOptions {
  signal?: AbortSignal;
}

export class ControlPlaneClientError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = 'ControlPlaneClientError';
    this.status = status;
  }
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs?: number): Promise<Response> {
  const controller = new AbortController();
  const timer = timeoutMs ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted) {
      throw new ControlPlaneClientError('control plane request timed out');
    }
    throw new ControlPlaneClientError('control plane request failed');
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function request<T>(config: ControlPlaneConfig, path: string, init: RequestInit = {}, timeoutMs?: number): Promise<T> {
  const attempt = async (token: string): Promise<Response> =>
    fetchWithTimeout(`${config.url}${path}`, {
      ...init,
      headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token}` },
    }, timeoutMs);

  let token = await getDesktopToken();
  if (!token) throw new ControlPlaneClientError('control plane not configured');

  let response = await attempt(token);
  if (response.status === 401) {
    await response.body?.cancel().catch(() => undefined);
    resetControlPlaneTokenCache();
    token = await getDesktopToken();
    if (!token) throw new ControlPlaneClientError('control plane not configured');
    response = await attempt(token);
  }

  if (!response.ok) {
    let message = `the control plane answered HTTP ${response.status}`;
    try {
      const parsed = (await response.json().catch(() => null)) as { message?: unknown } | null;
      if (typeof parsed?.message === 'string') message = parsed.message;
    } catch {
      // Keep the default message.
    }
    throw new ControlPlaneClientError(message, response.status);
  }

  if (response.status === 204) {
    return undefined as T;
  }

  return (await response.json()) as T;
}

function json(body: unknown): RequestInit {
  return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

/** What the owner picked in the composer for one message. */
export interface MessageChoices {
  conversationId?: string;
  model?: string;
  effort?: string;
  asAgent?: string;
}

export const controlPlaneClient = {
  /** Scoped Brain entries. The caller has already decided which scopes the desktop user may reach. */
  async brain<T>(path: string, method: 'GET' | 'POST' | 'PATCH' = 'GET', body?: unknown): Promise<T> {
    const config = controlPlaneConfig();
    if (!config) throw new ControlPlaneClientError('control plane not configured');
    const init = body === undefined ? { method } : { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
    return request<T>(config, `/api/v1/brain/entries${path}`, init, REQUEST_TIMEOUT_MS);
  },

  /** The whiteboard of a project: `board` saves, without it the drawing is read. */
  async board(projectId: string, since: number, board?: unknown): Promise<{ content: unknown; version: number }> {
    const config = controlPlaneConfig();
    if (!config) throw new ControlPlaneClientError('control plane not configured');
    const init = board === undefined ? { method: 'GET' } : { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(board) };
    return request(config, `/api/v1/projects/${encodeURIComponent(projectId)}/board${since > 0 ? `?since=${since}` : ''}`, init, REQUEST_TIMEOUT_MS);
  },

  async boardPresence(projectId: string, peer: unknown): Promise<unknown> {
    const config = controlPlaneConfig();
    if (!config) throw new ControlPlaneClientError('control plane not configured');
    return request(config, `/api/v1/projects/${encodeURIComponent(projectId)}/board/presence`, json(peer), REQUEST_TIMEOUT_MS);
  },

  /** Registers an agent with its instructions; the same slug returns the same agent. */
  async registerAgent(body: { name: string; slug: string; system_prompt: string }): Promise<string> {
    const config = controlPlaneConfig();
    if (!config) throw new ControlPlaneClientError('control plane not configured');
    const agent = await request<{ id?: unknown }>(config, '/api/v1/agents', json({ ...body, project_id: null, runtime: 'opencode', command: 'opencode' }), REQUEST_TIMEOUT_MS);
    if (typeof agent.id !== 'string' || !UUID.test(agent.id)) throw new ControlPlaneClientError('the control plane returned an agent without an id');
    return agent.id;
  },

  /** Get the Orchestrator agent id. */
  async getOrchestratorId(): Promise<string> {
    const config = controlPlaneConfig();
    if (!config) throw new ControlPlaneClientError('control plane not configured');

    const response = await request<{ id?: unknown }>(config, '/api/v1/agents/orchestrator', { method: 'GET' }, CONNECT_TIMEOUT_MS);
    if (typeof response.id !== 'string' || !UUID.test(response.id)) {
      throw new ControlPlaneClientError('the control plane returned an Orchestrator without an id');
    }
    return response.id;
  },

  /**
   * Resolves a caller-held control plane bearer token to its identity, for the Node
   * authenticate fallback: the token was minted by Rust sign-in, so Rust is the only
   * authority that can vouch for it. Any failure (unconfigured, rejected, unreachable)
   * answers null and the caller falls back to its own session check alone.
   */
  async meWithToken(token: string): Promise<{ email: string; name: string; role: string } | null> {
    const config = controlPlaneConfig();
    if (!config) return null;
    try {
      const response = await fetchWithTimeout(
        `${config.url}/api/v1/auth/me`,
        { headers: { Authorization: `Bearer ${token}` } },
        CONNECT_TIMEOUT_MS,
      );
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return null;
      }
      const body = (await response.json().catch(() => null)) as {
        user?: { email?: unknown; name?: unknown };
        role?: unknown;
      } | null;
      if (typeof body?.user?.email !== 'string' || typeof body.role !== 'string') return null;
      return {
        email: body.user.email,
        name: typeof body.user.name === 'string' ? body.user.name : '',
        role: body.role,
      };
    } catch {
      return null;
    }
  },

  /** List control plane projects. */
  async listProjects(): Promise<{ items: Project[] }> {
    const config = controlPlaneConfig();
    if (!config) throw new ControlPlaneClientError('control plane not configured');
    return request<{ items: Project[] }>(config, '/api/v1/projects', { method: 'GET' }, REQUEST_TIMEOUT_MS);
  },

  /** Create a control plane project. */
  async createProject(name: string): Promise<Project> {
    const config = controlPlaneConfig();
    if (!config) throw new ControlPlaneClientError('control plane not configured');
    return request<Project>(config, '/api/v1/projects', json({ name }), REQUEST_TIMEOUT_MS);
  },

  /** Index a project's knowledge. */
  async indexKnowledge(projectId: string, name: string, rootPath: string): Promise<void> {
    const config = controlPlaneConfig();
    if (!config) throw new ControlPlaneClientError('control plane not configured');
    await request(config, '/api/v1/knowledge/index', json({ project_id: projectId, name, root_path: rootPath }), INDEX_TIMEOUT_MS);
  },

  /** Create a run. */
  async createRun(projectId: string, goal: string): Promise<RunResponse> {
    const config = controlPlaneConfig();
    if (!config) throw new ControlPlaneClientError('control plane not configured');
    return request<RunResponse>(config, '/api/v1/runs', json({ project_id: projectId, goal }), REQUEST_TIMEOUT_MS);
  },

  /** Send a message to an agent and return the raw Response for SSE streaming. */
  async sendMessageStream(
    agentId: string,
    content: string,
    projectId?: string,
    runId?: string,
    choices: MessageChoices = {},
  ): Promise<Response> {
    const config = controlPlaneConfig();
    if (!config) throw new ControlPlaneClientError('control plane not configured');

    const body: Record<string, unknown> = { content };
    if (projectId && UUID.test(projectId)) body.project_id = projectId;
    if (runId) body.run_id = runId;
    if (choices.conversationId) body.conversation_id = choices.conversationId;
    if (choices.model && choices.model !== 'auto') body.model = choices.model;
    if (choices.effort) body.effort = choices.effort;
    if (choices.asAgent && UUID.test(choices.asAgent)) body.as_agent = choices.asAgent;

    const attempt = async (token: string): Promise<Response> =>
      fetchWithTimeout(`${config.url}/api/v1/agents/${agentId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });

    let token = await getDesktopToken();
    if (!token) throw new ControlPlaneClientError('control plane not configured');

    let response = await attempt(token);
    if (response.status === 401) {
      await response.body?.cancel().catch(() => undefined);
      resetControlPlaneTokenCache();
      token = await getDesktopToken();
      if (!token) throw new ControlPlaneClientError('control plane not configured');
      response = await attempt(token);
    }

    return response;
  },

  /** The run's own event stream: what each worker did, its evidence and its review. */
  async openRunEvents(runId: string, since = 0): Promise<Response> {
    const config = controlPlaneConfig();
    if (!config) throw new ControlPlaneClientError('control plane not configured');
    if (!UUID.test(runId)) throw new ControlPlaneClientError('invalid run id');

    const attempt = async (token: string): Promise<Response> =>
      fetchWithTimeout(`${config.url}/api/v1/runs/${runId}/events`, {
        method: 'GET',
        headers: {
          Accept: 'text/event-stream',
          Authorization: `Bearer ${token}`,
          ...(since > 0 ? { 'Last-Event-ID': String(since) } : {}),
        },
      });

    let token = await getDesktopToken();
    if (!token) throw new ControlPlaneClientError('control plane not configured');

    let response = await attempt(token);
    if (response.status === 401) {
      await response.body?.cancel().catch(() => undefined);
      resetControlPlaneTokenCache();
      token = await getDesktopToken();
      if (!token) throw new ControlPlaneClientError('control plane not configured');
      response = await attempt(token);
    }

    return response;
  },

  /** What the chat menus may offer. */
  async chatOptions(): Promise<ChatOptions> {
    const config = controlPlaneConfig();
    if (!config) throw new ControlPlaneClientError('control plane not configured');
    return request<ChatOptions>(config, '/api/v1/orchestrator/options', { method: 'GET' }, REQUEST_TIMEOUT_MS);
  },

  /** Get task status. */
  async getTaskStatus(taskId: string): Promise<{ status: string; result_summary?: string | null }> {
    const config = controlPlaneConfig();
    if (!config) throw new ControlPlaneClientError('control plane not configured');
    if (!UUID.test(taskId)) throw new ControlPlaneClientError('invalid task id');
    return request<{ status: string; result_summary?: string | null }>(config, `/api/v1/tasks/${taskId}`, { method: 'GET' }, REQUEST_TIMEOUT_MS);
  },

  /** Validate orders for a run. */
  async validateOrders(runId: string, orders: string[]): Promise<{ valid: boolean; orders: Array<{ index: number; goal: string; files: string[]; steps: number; check: number; valid: boolean; violations: Array<{ rule: string; message: string }> }> }> {
    const config = controlPlaneConfig();
    if (!config) throw new ControlPlaneClientError('control plane not configured');
    return request(config, `/api/v1/runs/${runId}/orders/validate`, json({ orders }), REQUEST_TIMEOUT_MS);
  },

  /** Dispatch orders for a run. */
  async dispatchOrders(runId: string, orders: string[]): Promise<DispatchResponse> {
    const config = controlPlaneConfig();
    if (!config) throw new ControlPlaneClientError('control plane not configured');
    return request<DispatchResponse>(config, `/api/v1/runs/${runId}/dispatch`, json({ orders }), REQUEST_TIMEOUT_MS);
  },
};

export function resetOrchestratorCache(): void {
  // This is a no-op in the client; the orchestrator ID is fetched fresh each time.
  // If caching is needed, it can be added here.
}

export { UUID };
