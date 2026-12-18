export interface User {
  id: string;
  email: string;
  created_at: string;
}

export interface Organization {
  id: string;
  name: string;
  created_at: string;
}

export interface AuthResponse {
  user: User;
  organization: Organization;
  role: string;
  token: string;
}

export interface OidcProviderPublic {
  id: string;
  label: string;
  configured: boolean;
}

export interface AuthStatus {
  claimed: boolean;
  signupOpen: boolean;
  oidcProviders?: OidcProviderPublic[];
}

export interface GoogleSignInConfig {
  enabled: boolean;
  clientId?: string;
  projectId?: string;
  apiKey?: string;
  authDomain?: string;
}

export interface CurrentUserResponse {
  user: User;
  organization: Organization;
  role: string;
}

export interface Project {
  id: string;
  organization_id: string;
  name: string;
  status?: string;
  created_at: string;
}

export interface ProjectListResponse {
  items: Project[];
}

export interface Run {
  id: string;
  project_id: string;
  goal: string;
  status: string;
  current_round: number;
  created_at: string;
  updated_at: string;
}

export interface Task {
  id: string;
  run_id: string;
  agent: string;
  title: string;
  status: string;
  depends_on: string[];
  acceptance_criteria: string;
  result_summary: string | null;
  created_at: string;
  updated_at: string;
  priority: number;
}

export interface RunNode {
  run: Run;
  agents: { agent: string; tasks: Task[] }[];
  event_count: number;
  memory_count: number;
}

export interface ProjectTree {
  project_id: string;
  runs: RunNode[];
}

export interface CreateTaskPayload {
  agent: string;
  title: string;
  depends_on?: string[];
  acceptance_criteria: string;
  priority?: number;
}

export type TaskBoardColumn = 'pending' | 'running' | 'blocked' | 'done';

export interface ApiError {
  code: string;
  message: string;
}

export type CapabilitySupport = 'supported' | 'unsupported' | 'unknown';

export interface AgentCapabilities {
  non_interactive: CapabilitySupport;
  pty: CapabilitySupport;
  json_stream: CapabilitySupport;
  resume: CapabilitySupport;
  tool_policy: CapabilitySupport;
  verified: boolean;
}

export interface DiscoveredAgent {
  id: string;
  display_name: string;
  binary_name: string;
  executable_path: string;
  version: string | null;
  version_probed: boolean;
  adapter_tier: string;
  status: string;
  capabilities: AgentCapabilities;
}

export interface DiscoveryReport {
  scanned_at: string;
  agents: DiscoveredAgent[];
  summary: {
    executables_found: number;
    verified_integrations: number;
    generic_adapters: number;
  };
}

export interface AgentSessionRecord {
  id: string;
  organization_id: string;
  project_id: string | null;
  run_id: string | null;
  task_id: string | null;
  agent_registration_id: string | null;
  runtime: string;
  program: string;
  args: string[];
  working_directory: string | null;
  status: string;
  pid: number | null;
  native_session_id: string | null;
  exit_code: number | null;
  created_at: string;
  ended_at: string | null;
  last_heartbeat_at: string;
}

export interface ProjectBoardTask {
  id: string;
  key: string;
  projectId: string;
  title: string;
  description: string;
  status: string;
  priority: string;
  taskId?: string;
  linkedRunIds?: string[];
}

export interface ProjectMessage {
  id: string;
  projectId: string;
  taskId?: string;
  fromSessionId?: string;
  fromAgentId?: string;
  toSessionId?: string;
  toAgentId?: string;
  toRole?: string;
  subject: string;
  body: string;
  createdAt: string;
  readAt?: string;
}

export interface ProductionView {
  projectId: string;
  overallStatus: 'up' | 'down' | 'unknown';
  services: Array<{ id: string; serviceName: string; state: string; source: string; checkedAt: string }>;
  lastRelease?: { version: string; commitSha?: string; deployedAt: string; source: string };
  openIncidents: Array<{ id: string; title: string; severity: string; status: string; summary: string; createdAt: string; updatedAt: string }>;
  failedRuns: Array<{ id: string; goal: string; status: string; updatedAt: string }>;
  activeAgents: Array<{ id: string; paneId: string; name: string; cliId: string; state: string; lastHeartbeatAt?: string; workingDirectory: string }>;
  generatedAt: string;
}

export interface ProjectMessagesResponse {
  messages: ProjectMessage[];
  unreadCount: number;
}

export interface HerdrAgentSession {
  id: string;
  paneId: string;
  name: string;
  projectId?: string;
  cliId: string;
  model?: string;
  state: 'working' | 'idle' | 'blocked' | 'done' | 'offline';
  lastHeartbeatAt?: string;
  lastActivityAt?: string;
  agentRegistrationId?: string;
  workingDirectory: string;
  createdAt: string;
  updatedAt: string;
  endedAt?: string;
}

export interface AgentSessionEventRecord {
  id: number;
  session_id: string;
  stream: string;
  kind: string;
  payload: unknown;
  created_at: string;
}

export interface AgentSessionDetail {
  session: AgentSessionRecord;
  output_history: string;
  events: AgentSessionEventRecord[];
}

export interface OrderViolation {
  rule: string;
  message: string;
}

export interface OrderVerdict {
  index: number;
  goal: string;
  files: string[];
  steps: number;
  check: number;
  valid: boolean;
  violations: OrderViolation[];
}

export interface ValidateOrdersResponse {
  valid: boolean;
  orders: OrderVerdict[];
}

export interface DispatchedTask {
  task_id: string;
  order_index: number;
  title: string;
  agent: string;
}

export interface DispatchResponse {
  run_id: string;
  tasks: DispatchedTask[];
}

export interface TaskReview {
  id: string;
  task_id: string;
  run_id: string;
  reviewer: string;
  verdict: 'ok' | 'fail' | string;
  notes: string;
  created_at: string;
}

export interface EvidenceRecord {
  id: string;
  task_id: string;
  run_id: string;
  commit_sha: string;
  commands: string[];
  exit_codes: number[];
  test_report: string;
  artifact_url: string | null;
  passed: boolean;
  created_at: string;
}


export type BrainScope = 'owner' | 'team' | 'project' | 'agent';
export type BrainEntryStatus = 'draft' | 'active' | 'archived';
export type BrainEntryKind =
  | 'policy'
  | 'standard'
  | 'decision'
  | 'lesson'
  | 'context'
  | 'runbook'
  | 'memory'
  | 'preference'
  | 'pattern';

export interface ScopedBrainEntry {
  id: string;
  organization_id: string;
  scope: BrainScope;
  scope_id: string;
  kind: BrainEntryKind;
  title: string;
  content: string;
  tags: string[];
  status: BrainEntryStatus;
  version: number;
  source_entry_id: string | null;
  created_by: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
}

export interface ScopedBrainEntryVersion {
  entry_id: string;
  version: number;
  title: string;
  content: string;
  tags: string[];
  status: BrainEntryStatus;
  source_entry_id: string | null;
  created_by: string;
  created_at: string;
}

export interface ControlPlaneAgent {
  id: string;
  organization_id: string;
  project_id: string | null;
  name: string;
  slug: string | null;
  runtime: string;
  model: string | null;
  enabled: boolean;
}

export interface ProjectTeamView {
  team: {
    id: string;
    organization_id: string;
    project_id: string;
    current_version: number;
    created_at: string;
    updated_at: string;
  };
  current_version: {
    id: string;
    team_id: string;
    version: number;
    note: string;
    created_at: string;
  } | null;
  members: Array<{
    id: string;
    team_version_id: string;
    agent_id: string;
    role: 'coordinator' | 'worker' | 'reviewer' | 'monitor';
    vertical: string | null;
    budget_limit_cents: number | null;
    created_at: string;
  }>;
}

export interface PushConfig {
  enabled: boolean;
  publicKey: string;
}

export interface PushSubscriptionRecord {
  id: string;
  endpoint: string;
  userAgent: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PushPreferences {
  runFinished: boolean;
  runFailed: boolean;
  needsDecision: boolean;
  routineLimit: boolean;
}

export interface PushTestResult {
  notificationId: string;
  sent: number;
  gone: number;
  failed: number;
}

export interface McpConnector {
  id: string;
  slug: string;
  name: string;
  description: string;
  transport: string;
  endpointUrl?: string;
  command?: string;
  category: string;
  tools: string[];
  enabled: boolean;
  status: string;
  source: string;
  secretEnvVar?: string;
  hasSecret: boolean;
  mcpAppSpec?: string;
  lastTestedAt?: string;
  lastError?: string;
  installedAt: string;
  updatedAt: string;
}

export interface CuratedMcpItem {
  slug: string;
  name: string;
  description: string;
  transport: string;
  defaultEndpointUrl?: string;
  defaultCommand?: string;
  category: string;
  tools: string[];
  secretEnvVar?: string;
  mcpAppSpec?: string;
}
