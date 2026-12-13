import type {
  AgentRegistration,
  AgentSessionDetail,
  AgentSessionRecord,
  ApiError,
  AuthResponse,
  CreateTaskPayload,
  CurrentUserResponse,
  DiscoveryReport,
  DispatchResponse,
  EvidenceRecord,
  Project,
  ProjectListResponse,
  ProjectTree,
  Run,
  Task,
  TaskReview,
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

/** The API origin the same-origin build talks to, without the trailing slash. */
export function apiBase(): string {
  return BASE_URL;
}

/** The bearer header every endpoint, including the session stream, expects. */
export function authorizedHeaders(): Headers {
  const headers = new Headers({ Accept: 'text/event-stream' });
  const token = getToken();
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  return headers;
}

export const api = {
  register(email: string, password: string): Promise<AuthResponse> {
    return request<AuthResponse>('/api/v1/auth/register', json({ email, password }));
  },

  login(email: string, password: string): Promise<AuthResponse> {
    return request<AuthResponse>('/api/v1/auth/login', json({ email, password }));
  },

  logout(): Promise<void> {
    return request<void>('/api/v1/auth/logout', { method: 'POST' });
  },

  me(): Promise<CurrentUserResponse> {
    return request<CurrentUserResponse>('/api/v1/auth/me');
  },

  listProjects(): Promise<ProjectListResponse> {
    return request<ProjectListResponse>('/api/v1/projects');
  },

  createProject(name: string): Promise<Project> {
    return request<Project>('/api/v1/projects', json({ name }));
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

  spawnAgentSession(payload: {
    agent_id?: string;
    runtime?: string;
    command?: string;
    prompt: string;
    working_directory?: string;
    use_pty?: boolean;
    timeout_secs?: number;
    model?: string;
    project_id?: string;
    run_id?: string;
    task_id?: string;
  }): Promise<AgentSessionRecord> {
    return request<AgentSessionRecord>('/api/v1/agents/sessions', json(payload));
  },

  listAgentRegistrations(projectId?: string): Promise<AgentRegistration[]> {
    const query = projectId ? `?${new URLSearchParams({ project_id: projectId })}` : '';
    return request<AgentRegistration[]>(`/api/v1/agents${query}`);
  },

  getAgentSession(sessionId: string): Promise<AgentSessionDetail> {
    return request<AgentSessionDetail>(`/api/v1/agents/sessions/${sessionId}`);
  },

  interruptAgentSession(sessionId: string): Promise<void> {
    return request<void>(`/api/v1/agents/sessions/${sessionId}/interrupt`, { method: 'POST' });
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

  listReviews(taskId: string): Promise<TaskReview[]> {
    return request<TaskReview[]>(`/api/v1/tasks/${taskId}/reviews`);
  },

  listEvidence(taskId: string): Promise<EvidenceRecord[]> {
    return request<EvidenceRecord[]>(`/api/v1/tasks/${taskId}/evidence`);
  },
};
