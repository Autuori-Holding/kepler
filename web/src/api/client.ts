import type {
  AgentSessionDetail,
  AgentSessionRecord,
  CuratedMcpItem,
  HerdrAgentSession,
  McpConnector,
  ProjectBoardTask,
  ProjectMessage,
  ProjectMessagesResponse,
  ProductionView,
  BrainEntryKind,
  BrainEntryStatus,
  BrainScope,
  ControlPlaneAgent,
  ApiError,
  AuthResponse,
  AuthStatus,
  CreateTaskPayload,
  CurrentUserResponse,
  GoogleSignInConfig,
  DiscoveryReport,
  DispatchResponse,
  EvidenceRecord,
  Project,
  ProjectListResponse,
  ProjectTree,
  ProjectTeamView,
  PushConfig,
  PushPreferences,
  PushSubscriptionRecord,
  PushTestResult,
  Run,
  Task,
  TaskReview,
  ScopedBrainEntry,
  ScopedBrainEntryVersion,
  ValidateOrdersResponse,
} from './types';

const BASE_URL = (import.meta.env.VITE_API_URL as string | undefined)?.replace(/\/+$/, '') ?? '';
const TOKEN_KEY = 'kepler.auth.token';
export const UNAUTHORIZED_EVENT = 'kepler:unauthorized';

export class ApiRequestError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiRequestError';
    this.status = status;
    this.code = code;
  }
}

export function getToken(): string | null {
  return sessionStorage.getItem(TOKEN_KEY);
}

export function setToken(token: string | null): void {
  if (token) {
    sessionStorage.setItem(TOKEN_KEY, token);
  } else {
    sessionStorage.removeItem(TOKEN_KEY);
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  const token = getToken();

  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  if (init.body != null && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  let response: Response;
  try {
    response = await fetch(`${BASE_URL}${path}`, { ...init, headers });
  } catch {
    throw new ApiRequestError(0, 'network_error', 'Cannot reach the Kepler API. Is the server running?');
  }

  if (response.status === 401) {
    setToken(null);
    window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
  }

  if (response.status === 204) {
    return undefined as T;
  }

  const text = await response.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }

  if (!response.ok) {
    const apiError = body as ApiError | null;
    throw new ApiRequestError(
      response.status,
      apiError?.code ?? 'request_failed',
      apiError?.message ?? `Request failed with status ${response.status}`,
    );
  }

  return body as T;
}

function json(body: unknown): RequestInit {
  return { method: 'POST', body: JSON.stringify(body) };
}

export const api = {
  register(email: string, password: string): Promise<AuthResponse> {
    return request<AuthResponse>('/api/v1/auth/register', json({ email, password }));
  },

  login(email: string, password: string): Promise<AuthResponse> {
    return request<AuthResponse>('/api/v1/auth/login', json({ email, password }));
  },

  authStatus(): Promise<AuthStatus> {
    return request<AuthStatus>('/api/v1/auth/status');
  },

  googleConfig(): Promise<GoogleSignInConfig> {
    return request<GoogleSignInConfig>('/api/v1/auth/google/config');
  },

  googleSignIn(idToken: string): Promise<AuthResponse> {
    return request<AuthResponse>('/api/v1/auth/google', json({ idToken }));
  },

  exchangeOidcLogin(code: string): Promise<AuthResponse> {
    return request<AuthResponse>('/api/v1/auth/oidc/exchange', json({ code }));
  },

  oidcLoginUrl(provider: 'github' | 'google' | 'okta'): string {
    return `${BASE_URL}/api/v1/auth/oidc/login/${provider}?return_to=${encodeURIComponent('/app/')}`;
  },

  logout(): Promise<void> {
    return request<void>('/api/v1/auth/logout', { method: 'POST' });
  },

  me(): Promise<CurrentUserResponse> {
    return request<CurrentUserResponse>('/api/v1/auth/me');
  },

  listProjectCards(): Promise<ProjectBoardTask[]> {
    return request<{ tasks: ProjectBoardTask[] }>('/api/v1/tasks').then((result) => result.tasks);
  },

  createProjectCard(payload: { projectId: string; title: string; description?: string; status?: string; priority?: string }): Promise<ProjectBoardTask> {
    return request<{ task: ProjectBoardTask }>('/api/v1/tasks', json(payload)).then((result) => result.task);
  },

  updateProjectCard(id: string, patch: Partial<Pick<ProjectBoardTask, 'title' | 'description' | 'status' | 'priority'>>): Promise<ProjectBoardTask> {
    return request<{ task: ProjectBoardTask }>(`/api/v1/tasks/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }).then((result) => result.task);
  },

  deleteProjectCard(id: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/api/v1/tasks/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  listProjectMessages(projectId: string, sessionId?: string): Promise<ProjectMessagesResponse> {
    const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
    return request<ProjectMessagesResponse>(`/api/v1/projects/${encodeURIComponent(projectId)}/messages${query}`);
  },

  createProjectMessage(projectId: string, payload: {
    taskId?: string;
    fromSessionId?: string;
    toSessionId?: string;
    toRole?: string;
    subject: string;
    body: string;
  }): Promise<ProjectMessage> {
    return request<{ message: ProjectMessage }>(`/api/v1/projects/${encodeURIComponent(projectId)}/messages`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }).then((result) => result.message);
  },

  getProjectProduction(projectId: string): Promise<ProductionView> {
    return request<ProductionView>(`/api/v1/projects/${encodeURIComponent(projectId)}/production`);
  },

  markProjectMessageRead(projectId: string, messageId: string): Promise<ProjectMessage> {
    return request<{ message: ProjectMessage }>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/messages/${encodeURIComponent(messageId)}/read`,
      { method: 'POST' },
    ).then((result) => result.message);
  },

  listProjects(): Promise<ProjectListResponse> {
    return request<ProjectListResponse>('/api/v1/projects');
  },

  createProject(name: string): Promise<Project> {
    return request<Project>('/api/v1/projects', json({ name }));
  },

  pushConfig(): Promise<PushConfig> {
    return request<PushConfig>('/api/v1/push/config');
  },

  listPushSubscriptions(): Promise<PushSubscriptionRecord[]> {
    return request<{ subscriptions: PushSubscriptionRecord[] }>('/api/v1/push/subscriptions')
      .then((result) => result.subscriptions);
  },

  subscribePush(payload: {
    endpoint: string;
    keys: { p256dh: string; auth: string };
    userAgent?: string;
  }): Promise<PushSubscriptionRecord> {
    return request<PushSubscriptionRecord>('/api/v1/push/subscriptions', json(payload));
  },

  unsubscribePush(subscriptionId: string): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/api/v1/push/subscriptions/${subscriptionId}`, {
      method: 'DELETE',
    });
  },

  sendTestPush(): Promise<PushTestResult> {
    return request<PushTestResult>('/api/v1/push/test', { method: 'POST' });
  },

  getPushPreferences(): Promise<PushPreferences> {
    return request<{ preferences: PushPreferences }>('/api/v1/push/preferences')
      .then((result) => result.preferences);
  },

  updatePushPreferences(patch: Partial<PushPreferences>): Promise<PushPreferences> {
    return request<{ preferences: PushPreferences }>('/api/v1/push/preferences', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }).then((result) => result.preferences);
  },

  listAgents(projectId: string): Promise<ControlPlaneAgent[]> {
    const query = new URLSearchParams({ project_id: projectId });
    return request<{ agents: ControlPlaneAgent[] }>(`/api/v1/agents?${query.toString()}`)
      .then((result) => result.agents);
  },

  getProjectTeam(projectId: string): Promise<ProjectTeamView> {
    return request<ProjectTeamView>(`/api/v1/projects/${projectId}/team`);
  },

  listScopedBrainEntries(
    scope: BrainScope,
    options: { scopeId?: string; q?: string; status?: BrainEntryStatus | 'all' } = {},
  ): Promise<ScopedBrainEntry[]> {
    const query = new URLSearchParams({ scope });
    if (options.scopeId) query.set('scope_id', options.scopeId);
    if (options.q?.trim()) query.set('q', options.q.trim());
    if (options.status) query.set('status', options.status);
    return request<ScopedBrainEntry[]>(`/api/v1/brain/entries?${query.toString()}`);
  },

  createScopedBrainEntry(payload: {
    scope: BrainScope;
    scope_id?: string;
    kind: BrainEntryKind;
    title: string;
    content: string;
    tags: string[];
  }): Promise<ScopedBrainEntry> {
    return request<ScopedBrainEntry>('/api/v1/brain/entries', json(payload));
  },

  updateScopedBrainEntry(
    entryId: string,
    payload: {
      title?: string;
      content?: string;
      tags?: string[];
      status?: BrainEntryStatus;
    },
  ): Promise<ScopedBrainEntry> {
    return request<ScopedBrainEntry>(`/api/v1/brain/entries/${entryId}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
  },

  archiveScopedBrainEntry(entryId: string): Promise<ScopedBrainEntry> {
    return request<ScopedBrainEntry>(`/api/v1/brain/entries/${entryId}`, { method: 'DELETE' });
  },

  promoteScopedBrainEntry(
    entryId: string,
    targetScope: BrainScope,
    targetId?: string,
  ): Promise<ScopedBrainEntry> {
    return request<ScopedBrainEntry>(`/api/v1/brain/entries/${entryId}/promote`, json({
      target_scope: targetScope,
      target_id: targetId,
    }));
  },

  listScopedBrainVersions(entryId: string): Promise<ScopedBrainEntryVersion[]> {
    return request<ScopedBrainEntryVersion[]>(`/api/v1/brain/entries/${entryId}/versions`);
  },

  listRuns(projectId: string): Promise<Run[]> {
    const query = new URLSearchParams({ project_id: projectId });
    return request<Run[]>(`/api/v1/runs?${query.toString()}`);
  },

  createRun(projectId: string, goal: string): Promise<Run> {
    return request<Run>('/api/v1/runs', json({ project_id: projectId, goal }));
  },

  getRun(runId: string): Promise<Run> {
    return request<Run>(`/api/v1/runs/${runId}`);
  },

  projectTree(projectId: string): Promise<ProjectTree> {
    return request<ProjectTree>(`/api/v1/projects/${projectId}/tree`);
  },

  createTask(runId: string, payload: CreateTaskPayload): Promise<Task> {
    return request<Task>(`/api/v1/runs/${runId}/tasks`, json(payload));
  },

  discoverAgents(): Promise<DiscoveryReport> {
    return request<DiscoveryReport>('/api/v1/agents/discover');
  },

  listAgentSessions(): Promise<AgentSessionRecord[]> {
    return request<AgentSessionRecord[]>('/api/v1/agents/sessions');
  },

  listConnectors(): Promise<{ servers: McpConnector[]; curatedCatalog: CuratedMcpItem[] }> {
    return request<{ servers: McpConnector[]; curatedCatalog: CuratedMcpItem[] }>('/api/v1/store/mcp');
  },

  installConnector(payload: Record<string, unknown>): Promise<McpConnector> {
    return request<{ server: McpConnector }>('/api/v1/store/mcp', json(payload)).then((result) => result.server);
  },

  updateConnector(id: string, patch: { enabled?: boolean }): Promise<McpConnector> {
    return request<{ server: McpConnector }>(`/api/v1/store/mcp/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }).then((result) => result.server);
  },

  probeConnector(id: string): Promise<{ ok: boolean; server: McpConnector; latencyMs?: number }> {
    return request<{ ok: boolean; server: McpConnector; latencyMs?: number }>(
      `/api/v1/store/mcp/${encodeURIComponent(id)}/probe`,
      { method: 'POST' },
    );
  },

  setConnectorSecret(id: string, secret: string, secretEnvVar?: string): Promise<McpConnector> {
    return request<{ ok: boolean; server: McpConnector }>(`/api/v1/store/mcp/${encodeURIComponent(id)}/secret`, {
      method: 'PUT',
      body: JSON.stringify({ secret, secretEnvVar }),
    }).then((result) => result.server);
  },

  deleteConnector(id: string): Promise<void> {
    return request<void>(`/api/v1/store/mcp/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  listHerdrSessions(): Promise<HerdrAgentSession[]> {
    return request<{ sessions: HerdrAgentSession[] }>('/api/v1/herdr/sessions').then((result) => result.sessions);
  },

  getAgentSession(sessionId: string): Promise<AgentSessionDetail> {
    return request<AgentSessionDetail>(`/api/v1/agents/sessions/${sessionId}`);
  },

  terminateAgentSession(sessionId: string): Promise<void> {
    return request<void>(`/api/v1/agents/sessions/${sessionId}`, { method: 'DELETE' });
  },

  killSwitchSessions(): Promise<{ terminated_session_ids: string[] }> {
    return request<{ terminated_session_ids: string[] }>('/api/v1/agents/sessions/kill-switch', {
      method: 'POST',
    });
  },

  validateOrders(runId: string, orders: string[]): Promise<ValidateOrdersResponse> {
    return request<ValidateOrdersResponse>(`/api/v1/runs/${runId}/orders/validate`, json({ orders }));
  },

  dispatchOrders(runId: string, orders: string[]): Promise<DispatchResponse> {
    return request<DispatchResponse>(`/api/v1/runs/${runId}/dispatch`, json({ orders }));
  },

  attachLocalRepository(projectId: string, localPath: string, name?: string): Promise<{ repository: { id: string; fullName: string }; alreadyAttached?: boolean }> {
    return request<{ repository: { id: string; fullName: string }; alreadyAttached?: boolean }>('/api/v1/repositories/attach-local', json({
      projectId,
      localPath,
      ...(name ? { name } : {}),
    }));
  },

  indexRepository(repositoryId: string): Promise<unknown> {
    return request<unknown>(`/api/v1/repositories/${repositoryId}/index`, json({}));
  },

  listWorkspaceWorktrees(projectId: string): Promise<{
    attached: boolean;
    repoFullName?: string;
    worktrees: Array<{ branch: string; head: string; path: string; isKeplerManaged?: boolean; isMain?: boolean }>;
  }> {
    return request(`/api/v1/workspace/worktrees?projectId=${encodeURIComponent(projectId)}`);
  },

  getWorkspaceWorktreeDiff(path: string, projectId: string): Promise<{
    path: string;
    branch: string;
    mainBranch: string;
    status: string;
    diff: string;
    commitCount: number;
  }> {
    const query = new URLSearchParams({ path, projectId });
    return request(`/api/v1/workspace/worktrees/diff?${query.toString()}`);
  },

  listReviews(taskId: string): Promise<TaskReview[]> {
    return request<TaskReview[]>(`/api/v1/tasks/${taskId}/reviews`);
  },

  listEvidence(taskId: string): Promise<EvidenceRecord[]> {
    return request<EvidenceRecord[]>(`/api/v1/tasks/${taskId}/evidence`);
  },
};
