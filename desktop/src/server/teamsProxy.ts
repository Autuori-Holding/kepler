import type { TeamAssignableAgent, TeamMember, TeamMemberRole, TeamView } from '../shared/commandCenter';

const REQUEST_TIMEOUT_MS = 5_000;
const TEAM_ROLES: readonly TeamMemberRole[] = ['coordinator', 'worker', 'reviewer', 'monitor'];

let cachedToken: string | null = null;

export function resetTeamProxyForTests(): void {
  cachedToken = null;
}

export interface TeamProxyResult {
  status: number;
  body: unknown;
}

interface ControlPlaneConfig {
  baseUrl: string;
  credential: string;
}

function controlPlaneConfig(): ControlPlaneConfig | null {
  const baseUrl = process.env.KEPLER_CONTROL_PLANE_URL?.trim();
  const credential = process.env.KEPLER_DESKTOP_CREDENTIAL?.trim();
  if (!baseUrl || !credential) return null;
  return { baseUrl: baseUrl.replace(/\/+$/, ''), credential };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function readInteger(value: unknown): number {
  const numeric = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(numeric) ? Math.trunc(numeric) : 0;
}

function readOptionalInteger(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const numeric = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isSafeInteger(numeric) && numeric >= 0 ? numeric : null;
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function mapAssignableAgent(value: unknown): TeamAssignableAgent | null {
  const agent = asRecord(value);
  if (!agent) return null;
  const id = readString(agent.id);
  const name = readString(agent.name);
  if (!isUuid(id) || !name || agent.enabled !== true) return null;
  return {
    id,
    name,
    runtime: readString(agent.runtime),
    model: typeof agent.model === 'string' ? agent.model : null,
    enabled: true,
    project_id: typeof agent.project_id === 'string' ? agent.project_id : null,
    ...(typeof agent.slug === 'string' ? { slug: agent.slug } : {}),
    ...(readString(agent.system_prompt) ? { system_prompt: readString(agent.system_prompt) } : {}),
  };
}

function readRole(value: unknown): TeamMemberRole {
  const role = readString(value);
  return (TEAM_ROLES as readonly string[]).includes(role) ? (role as TeamMemberRole) : 'worker';
}

function readToken(payload: unknown): string {
  const root = asRecord(payload) ?? {};
  const session = asRecord(root.session) ?? {};
  return readString(root.token) || readString(root.access_token) || readString(session.token);
}

/**
 * Normalises the control-plane team payload. The roster money stays integer cents,
 * and the team version is passed through so a caller never sees a stale roster label.
 */
export function mapTeamResponse(payload: unknown): TeamView {
  const root = asRecord(payload) ?? {};
  const team = asRecord(root.team) ?? root;
  const rawMembers = Array.isArray(root.members)
    ? root.members
    : Array.isArray(team.members)
      ? team.members
      : [];

  const members: TeamMember[] = rawMembers
    .map((entry) => {
      const member = asRecord(entry) ?? {};
      return {
        agent_id: readString(member.agent_id ?? member.agentId),
        role: readRole(member.role),
        vertical: readString(member.vertical),
        budget_limit_cents: readOptionalInteger(member.budget_limit_cents ?? member.budgetLimitCents),
      };
    })
    .filter((member) => member.agent_id !== '' || member.vertical !== '' || member.role !== 'worker');

  const rawAgents = Array.isArray(root.available_agents)
    ? root.available_agents
    : Array.isArray(root.availableAgents)
      ? root.availableAgents
      : Array.isArray(root.agents)
        ? root.agents
        : [];

  return {
    team: {
      id: readString(team.id),
      project_id: readString(team.project_id ?? team.projectId),
      current_version: readInteger(team.current_version ?? team.currentVersion),
    },
    members,
    available_agents: rawAgents.map(mapAssignableAgent).filter((agent): agent is TeamAssignableAgent => agent !== null),
  };
}

async function fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await globalThis.fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

type SessionResult = { ok: true; token: string } | { ok: false; result: TeamProxyResult };

async function openSession(config: ControlPlaneConfig): Promise<SessionResult> {
  const response = await fetchWithTimeout(`${config.baseUrl}/api/v1/desktop/session`, {
    method: 'POST',
    headers: { 'x-kepler-desktop-credential': config.credential },
  });
  if (!response.ok) {
    return { ok: false, result: { status: 502, body: { error: 'control plane authentication failed' } } };
  }
  const token = readToken(await readJson(response));
  if (!token) {
    return { ok: false, result: { status: 502, body: { error: 'control plane authentication failed' } } };
  }
  return { ok: true, token };
}

async function readTeam(config: ControlPlaneConfig, token: string, projectId: string): Promise<Response> {
  return fetchWithTimeout(`${config.baseUrl}/api/v1/projects/${encodeURIComponent(projectId)}/team`, {
    method: 'GET',
    headers: { authorization: `Bearer ${token}` },
  });
}

async function readAssignableAgents(config: ControlPlaneConfig, token: string, projectId: string): Promise<Response> {
  const query = new URLSearchParams({ project_id: projectId });
  return fetchWithTimeout(`${config.baseUrl}/api/v1/agents?${query.toString()}`, {
    method: 'GET',
    headers: { authorization: `Bearer ${token}` },
  });
}

async function writeTeam(
  config: ControlPlaneConfig,
  token: string,
  projectId: string,
  payload: { members: TeamMember[]; note: string },
): Promise<Response> {
  return fetchWithTimeout(`${config.baseUrl}/api/v1/projects/${encodeURIComponent(projectId)}/team`, {
    method: 'PUT',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      members: payload.members.map((member) => ({
        agent_id: member.agent_id,
        role: member.role,
        vertical: member.vertical || null,
        budget_limit_cents: member.budget_limit_cents,
      })),
      note: payload.note,
    }),
  });
}

async function authenticatedRequest(
  config: ControlPlaneConfig,
  request: (token: string) => Promise<Response>,
): Promise<Response> {
  let token = cachedToken;
  if (!token) {
    const session = await openSession(config);
    if (!session.ok) return new Response(JSON.stringify(session.result.body), { status: session.result.status });
    token = session.token;
    cachedToken = token;
  }

  let response = await request(token);
  if (response.status === 401) {
    cachedToken = null;
    const session = await openSession(config);
    if (!session.ok) return new Response(JSON.stringify(session.result.body), { status: session.result.status });
    token = session.token;
    cachedToken = token;
    response = await request(token);
  }
  if (response.status === 401) cachedToken = null;
  return response;
}

/**
 * Reads one project team through the Rust control plane. Returns null when the local
 * server has no control plane configured. Error bodies are fixed labels so neither the
 * credential nor an upstream URL can leak through the desktop API.
 */
export async function getProjectTeamFromControlPlane(projectId: string): Promise<TeamProxyResult | null> {
  const config = controlPlaneConfig();
  if (!config) return null;
  if (!projectId) return { status: 400, body: { error: 'project id required' } };

  try {
    const response = await authenticatedRequest(config, (token) => readTeam(config, token, projectId));
    if (response.status === 404) {
      return { status: 404, body: (await readJson(response)) ?? { error: 'team not found' } };
    }
    if (!response.ok) {
      return { status: response.status === 403 ? 403 : 502, body: { error: response.status === 403 ? 'forbidden' : 'control plane error' } };
    }

    const teamBody = await readJson(response);
    const agentsResponse = await authenticatedRequest(config, (token) => readAssignableAgents(config, token, projectId));
    if (!agentsResponse.ok) {
      return { status: agentsResponse.status === 403 ? 403 : 502, body: { error: 'could not load eligible agents' } };
    }
    const agentsBody = await readJson(agentsResponse);
    return {
      status: 200,
      body: mapTeamResponse({
        ...(asRecord(teamBody) ?? {}),
        available_agents: Array.isArray(agentsBody) ? agentsBody : [],
      }),
    };
  } catch {
    return { status: 502, body: { error: 'control plane unreachable' } };
  }
}

/** Every agent of the organisation, for the screens that have no project to scope them to. */
export async function getAgentsFromControlPlane(): Promise<TeamProxyResult | null> {
  const config = controlPlaneConfig();
  if (!config) return null;
  try {
    const response = await authenticatedRequest(config, (token) =>
      fetchWithTimeout(`${config.baseUrl}/api/v1/agents`, { method: 'GET', headers: { authorization: `Bearer ${token}` } }),
    );
    if (!response.ok) return { status: 502, body: { error: 'could not load agents' } };
    const agents = await readJson(response);
    const list = Array.isArray(agents) ? agents : ((agents as { agents?: unknown })?.agents ?? []);
    return { status: 200, body: { agents: mapTeamResponse({ available_agents: Array.isArray(list) ? list : [] }).available_agents } };
  } catch {
    return { status: 502, body: { error: 'control plane unreachable' } };
  }
}

/** Uninstalls an agent: the control plane also takes it off every team. */
export async function deleteAgentFromControlPlane(agentId: string): Promise<TeamProxyResult | null> {
  const config = controlPlaneConfig();
  if (!config) return null;
  if (!isUuid(agentId)) return { status: 400, body: { error: 'agent id required' } };
  try {
    const response = await authenticatedRequest(config, (token) =>
      fetchWithTimeout(`${config.baseUrl}/api/v1/agents/${agentId}`, { method: 'DELETE', headers: { authorization: `Bearer ${token}` } }),
    );
    if (!response.ok) return { status: response.status === 403 ? 403 : 502, body: { error: 'could not remove the agent' } };
    return { status: 200, body: { ok: true } };
  } catch {
    return { status: 502, body: { error: 'control plane unreachable' } };
  }
}

/** Writes a new immutable team version through the control plane. */
export async function updateProjectTeamInControlPlane(
  projectId: string,
  payload: { members: TeamMember[]; note: string },
): Promise<TeamProxyResult | null> {
  const config = controlPlaneConfig();
  if (!config) return null;
  if (!projectId) return { status: 400, body: { error: 'project id required' } };

  try {
    const response = await authenticatedRequest(config, (token) => writeTeam(config, token, projectId, payload));
    if (!response.ok) {
      const status = [400, 403, 404, 422].includes(response.status) ? response.status : 502;
      const body = await readJson(response);
      return { status, body: body ?? { error: status === 502 ? 'control plane error' : 'team update rejected' } };
    }
    return { status: 200, body: mapTeamResponse(await readJson(response)) };
  } catch {
    return { status: 502, body: { error: 'control plane unreachable' } };
  }
}
