import { createHash, randomBytes, randomUUID } from 'node:crypto';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import type {
  Agent,
  AgentProvider,
  AgentRun,
  AgentType,
  Approval,
  ApprovalType,
  AuthStatus,
  BudgetLimit,
  DocumentCategory,
  DocumentSourceOfTruth,
  GovernancePolicy,
  Incident,
  IncidentSeverity,
  IncidentStatus,
  IntegrationId,
  KnowledgeDocument,
  OidcProviderPublic,
  OverviewSummary,
  Permission,
  Project,
  Repository,
  RiskLevel,
  RunStatus,
  Task,
  TaskPriority,
  TaskStatus,
  TeamView,
} from '../shared/commandCenter';
import { checkErosHealth } from './integrations/eros';
import { checkGitHubHealth, syncGitHubRepository } from './integrations/github';
import { probeMcpServer } from './integrations/mcp';
import { checkOpenHandsHealth, dispatchOpenHandsRun, stopOpenHandsRun } from './integrations/openhands';
import { dispatchOperationalAlert } from './integrations/telemetryAndAlerts';
import { realtimeBus } from './realtimeBus';
import {
  RateLimiter,
  SESSION_COOKIE_NAME,
  SessionManager,
  buildSessionCookieHeader,
  hasPermission,
  isUsingEphemeralEncryptionKey,
  isValidRole,
  parseCookieHeader,
  redactSecrets,
  sanitizeHttpUrl,
  selfApprovalBlocked,
  timingSafeStringEqual,
  validateExternalUrl,
  validateGitHubRepoSlug,
  verifyHmacSha256Signature,
  verifyPassword,
} from './security';
import { createAutonomousRouter } from './autonomous/router';
import { AutonomousGovernorDaemon } from './autonomous/daemon';
import { createHerdrFabricRouter } from './autonomous/herdrRouter';
import { ingestWebhookPortfolioSignal } from './autonomous/portfolioMonitor';
import { createBrainRouter } from './brain/router';
import { controlPlaneConfig, searchProjectBrain } from './controlPlane';
import { findControlPlaneProjectId, taskStatuses, resolveControlPlaneProjectOnce } from './brain/runPlan';
import { controlPlaneClient, ControlPlaneClientError, UUID } from './controlPlaneClient';
import { createRoutineRouter } from './routines/router';
import { createWorkflowRouter } from './workflows/router';
import { createGovernorRouter } from './governor/router';
import { createPhase9Router } from './intelligence/router';
import { createWebParityRouter } from './execution/webParityRouter';
import { createStoreCatalogRouter } from './storeCatalogRouter';
import { createSwarmBoardRouter } from './swarmBoardRouter';
import { deleteAgentFromControlPlane, getAgentsFromControlPlane, getProjectTeamFromControlPlane, updateProjectTeamInControlPlane } from './teamsProxy';
import { mountBrainNotes } from './brainNotes';
import { brainNotesGateway } from './brainNotesGateway';
import { catalogSources, scanCatalog } from './agentCatalog';
import { mountAgentMarket } from './agentMarket';
import { type AuthedRequest as BaseAuthedRequest, nowIso, paramStr, str } from './routerHelpers';
import { CommandCenterStore, WorkspaceWriteConflict, type StoredUser } from './store';

interface AuthedRequest extends BaseAuthedRequest {
  rawBody?: Buffer;
}

const VALID_TASK_STATUSES: readonly TaskStatus[] = ['backlog', 'todo', 'in_progress', 'in_review', 'blocked', 'done'];
const VALID_TASK_PRIORITIES: readonly TaskPriority[] = ['critical', 'high', 'medium', 'low'];
const VALID_AGENT_PROVIDERS: readonly AgentProvider[] = ['openhands', 'herdr', 'eros', 'mcp', 'claude_code', 'codex'];
const VALID_AGENT_TYPES: readonly AgentType[] = ['coding', 'devops', 'review', 'mcp', 'orchestrator'];
const VALID_APPROVAL_TYPES: readonly ApprovalType[] = ['plan', 'pull_request', 'critical_file_edit', 'deployment', 'access_change', 'policy_change'];
const VALID_RISKS: readonly RiskLevel[] = ['low', 'medium', 'high', 'critical'];
const VALID_INCIDENT_SEV: readonly IncidentSeverity[] = ['sev1', 'sev2', 'sev3', 'sev4'];
const VALID_INCIDENT_STATUS: readonly IncidentStatus[] = ['open', 'investigating', 'mitigated', 'resolved'];
const VALID_DOC_CATS: readonly DocumentCategory[] = ['adr', 'runbook', 'incident_report', 'deployment_notes', 'checklist'];
const VALID_DOC_SOURCES: readonly DocumentSourceOfTruth[] = ['eros', 'repository', 'local'];
const VALID_RUN_STATUSES: readonly RunStatus[] = ['queued', 'running', 'awaiting_approval', 'succeeded', 'failed', 'stopped'];

// Input helpers (str, paramStr, nowIso) live in ./routerHelpers.ts.

function clientIp(req: Request): string {
  // X-Forwarded-For is chosen by the caller unless a reverse proxy rewrites it.
  // Trusting it by default let a client reset every rate-limit and lockout bucket
  // by sending a new address on each attempt. Honour the header only when the
  // deployment opts in, and then take the rightmost hop: an appending proxy
  // (nginx $proxy_add_x_forwarded_for) appends the address it actually saw, while
  // anything to its left is client-supplied.
  const fwd = req.headers['x-forwarded-for'];
  if (process.env.AUTCIR_TRUST_PROXY === 'true' && typeof fwd === 'string' && fwd.trim()) {
    const hops = fwd.split(',').map((hop) => hop.trim()).filter(Boolean);
    if (hops.length > 0) return hops[hops.length - 1];
  }
  return req.socket.remoteAddress || 'unknown';
}

export function createApiRouter(
  store: CommandCenterStore,
  sessions = new SessionManager(store.sqlite),
  daemon?: AutonomousGovernorDaemon,
  options: { allowHostWorkspace?: boolean } = {},
): Router {
  const router = express.Router();
  if (options.allowHostWorkspace === false) {
    router.use(['/autonomous/herdr', '/repositories/attach-local'], (_req, res) => {
      res.status(403).json({ error: 'Host workspace controls are available on the local Kepler server.' });
    });
    router.post('/repositories/:id/index', (req, res, next) => {
      const repository = store.getState().repositories.find((repo) => repo.id === req.params.id);
      if (repository?.localPath) {
        res.status(403).json({ error: 'Local repositories can only be indexed from local Kepler.' });
        return;
      }
      next();
    });
  }
  const apiLimiter = new RateLimiter();
  const authLimiter = new RateLimiter();

  // A drawing carries its own pictures; everything else stays at 1 MB.
  router.use('/projects/:projectId/board', express.json({ limit: '8mb' }));
  router.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        (req as AuthedRequest).rawBody = buf;
      },
    }),
  );

  // General API sliding-window rate limit (1500 reads / 300 writes per 60s per IP)
  router.use((req, res, next) => {
    if (req.path === '/health') {
      next();
      return;
    }
    const isRead = req.method === 'GET' || req.method === 'HEAD';
    const check = apiLimiter.check(
      `api:${isRead ? 'read' : 'write'}:${clientIp(req)}`,
      isRead ? 1500 : 300,
      60_000,
    );
    if (!check.allowed) {
      res.setHeader('Retry-After', String(check.retryAfterSec));
      res.status(429).json({ error: 'API rate limit exceeded. Retry later.' });
      return;
    }
    next();
  });

  // ---------------------------------------------------------------------------
  // Project-Level Ownership & Resource Scope Helpers (IDOR Defense)
  // ---------------------------------------------------------------------------

  const isOrgWidePrivileged = (user: StoredUser): boolean => user.role === 'owner' || user.role === 'admin';

  const canAccessProject = (user: StoredUser, project: Project): boolean => {
    if (isOrgWidePrivileged(user)) return true;
    return project.ownerId === user.id || project.memberIds.includes(user.id);
  };

  const canAccessProjectId = (user: StoredUser, projectId?: string): boolean => {
    if (isOrgWidePrivileged(user)) return true;
    if (!projectId) return true; // Org-wide item not bound to a specific project
    const project = store.getState().projects.find((p) => p.id === projectId);
    if (!project) return false;
    return canAccessProject(user, project);
  };

  const denyProjectAccess = (
    user: StoredUser,
    res: Response,
    resourceType: string,
    resourceId: string,
    projectId?: string,
  ): void => {
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: `${resourceType}:access_denied`,
      resourceType,
      resourceId,
      outcome: 'denied',
      details: `User "${user.email}" is not a member of project "${projectId || 'unknown'}"`,
    });
    res.status(403).json({ error: 'Access denied: you are not assigned to this project' });
  };

  const isSecureRequest = (req: Request): boolean => {
    const proto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0]?.trim().toLowerCase();
    return req.secure || proto === 'https';
  };

  const setSessionCookie = (req: Request, res: Response, token: string | null): void => {
    res.setHeader('Set-Cookie', buildSessionCookieHeader(token, { secure: isSecureRequest(req) }));
  };

  const getConfiguredOidcProviders = (): OidcProviderPublic[] => [
    {
      id: 'github',
      label: 'GitHub OAuth / OIDC',
      configured: Boolean(process.env.OIDC_GITHUB_CLIENT_ID?.trim() && process.env.OIDC_GITHUB_CLIENT_SECRET?.trim()),
      issuerUrl: 'https://github.com/login/oauth',
      clientId: process.env.OIDC_GITHUB_CLIENT_ID?.trim() || undefined,
    },
    {
      id: 'google',
      label: 'Google Workspace OIDC',
      configured: Boolean(process.env.OIDC_GOOGLE_CLIENT_ID?.trim() && process.env.OIDC_GOOGLE_CLIENT_SECRET?.trim()),
      issuerUrl: 'https://accounts.google.com',
      clientId: process.env.OIDC_GOOGLE_CLIENT_ID?.trim() || undefined,
    },
    {
      id: 'okta',
      label: 'Okta Enterprise OIDC',
      configured: Boolean(
        process.env.OIDC_OKTA_ISSUER_URL?.trim() &&
          process.env.OIDC_OKTA_CLIENT_ID?.trim() &&
          process.env.OIDC_OKTA_CLIENT_SECRET?.trim(),
      ),
      issuerUrl: process.env.OIDC_OKTA_ISSUER_URL?.trim() || undefined,
      clientId: process.env.OIDC_OKTA_CLIENT_ID?.trim() || undefined,
    },
  ];

  const oidcStates = new Map<string, { provider: 'github' | 'google' | 'okta'; createdAt: number }>();

  const authenticate = (req: AuthedRequest, res: Response, next: NextFunction): void => {
    const authHeader = req.headers.authorization;
    let token = '';
    let viaCookie = false;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.slice(7).trim();
    } else {
      const cookies = parseCookieHeader(req.headers.cookie);
      if (cookies[SESSION_COOKIE_NAME]) {
        token = cookies[SESSION_COOKIE_NAME].trim();
        viaCookie = true;
      }
    }
    if (!token) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    // CSRF defense-in-depth for cookie-authenticated state-changing requests
    const isMutation = !['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase());
    if (viaCookie && isMutation) {
      const hasClientHeader = req.headers['x-kepler-client'] === '1';
      const reqHost = (req.headers['x-forwarded-host']?.toString().split(',')[0]?.trim() || req.headers.host || '').toLowerCase();
      const originHeader = req.headers.origin;
      let sameOrigin = false;
      if (typeof originHeader === 'string' && reqHost) {
        try {
          sameOrigin = new URL(originHeader).host.toLowerCase() === reqHost;
        } catch {
          sameOrigin = false;
        }
      }
      if (!hasClientHeader && !sameOrigin) {
        res.status(403).json({ error: 'CSRF check failed: missing X-Kepler-Client header or same-origin Origin' });
        return;
      }
    }
    const session = sessions.get(token);
    if (!session) {
      if (viaCookie) setSessionCookie(req, res, null);
      res.status(401).json({ error: 'Session expired or invalid' });
      return;
    }
    const user = store.getState().users.find((u) => u.id === session.userId && u.status === 'active');
    if (!user) {
      sessions.revoke(token);
      if (viaCookie) setSessionCookie(req, res, null);
      res.status(401).json({ error: 'User account is inactive' });
      return;
    }
    req.autcirUser = user;
    req.autcirToken = token;
    next();
  };

  const requirePerm = (perm: Permission, resourceType: string) => {
    return (req: AuthedRequest, res: Response, next: NextFunction): void => {
      const user = req.autcirUser;
      if (!user) {
        res.status(401).json({ error: 'Authentication required' });
        return;
      }
      if (!hasPermission(user.role, perm)) {
        store.appendAudit({
          actorUserId: user.id,
          actorEmail: user.email,
          actorRole: user.role,
          action: `${resourceType}:${perm}`,
          resourceType,
          resourceId: paramStr(req.params.id) || '*',
          outcome: 'denied',
          details: `Role "${user.role}" lacks required permission "${perm}"`,
        });
        res.status(403).json({ error: `Insufficient role permissions (${perm} required)` });
        return;
      }
      next();
    };
  };

  // ---------------------------------------------------------------------------
  // Public Health, Auth & Signed Webhook Endpoints
  // ---------------------------------------------------------------------------

  router.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'autcir-devops-command-center',
      version: '1.0.0',
      timestamp: nowIso(),
    });
  });

  router.get('/auth/status', (_req, res) => {
    const state = store.getState();
    const eros = state.integrations.find((i) => i.id === 'eros');
    const payload: AuthStatus = {
      claimed: state.users.length > 0,
      passcodeEnabled: Boolean(process.env.AUTCIR_ADMIN_PASSCODE?.trim()),
      organizationName: state.organization.name,
      erosConfigured: Boolean(eros?.endpointUrl),
      ephemeralEncryptionKey: isUsingEphemeralEncryptionKey(),
      oidcProviders: getConfiguredOidcProviders(),
    };
    res.json(payload);
  });

  router.get('/auth/oidc/providers', (_req, res) => {
    res.json({ providers: getConfiguredOidcProviders() });
  });

  router.get('/auth/oidc/start/:provider', (req, res) => {
    const providerId = paramStr(req.params.provider) as 'github' | 'google' | 'okta';
    const provider = getConfiguredOidcProviders().find((p) => p.id === providerId);
    if (!provider) {
      res.status(404).json({ error: 'Unsupported OIDC provider' });
      return;
    }
    if (!provider.configured || !provider.clientId) {
      res.status(503).json({
        error: `${provider.label} is not configured on this server. Export OIDC_${providerId.toUpperCase()}_CLIENT_ID and OIDC_${providerId.toUpperCase()}_CLIENT_SECRET.`,
      });
      return;
    }
    const stateToken = randomBytes(24).toString('hex');
    oidcStates.set(stateToken, { provider: providerId, createdAt: Date.now() });
    // Prune stale OIDC states older than 10 minutes
    const cutoff = Date.now() - 10 * 60_000;
    for (const [k, v] of oidcStates.entries()) {
      if (v.createdAt < cutoff) oidcStates.delete(k);
    }
    const proto = isSecureRequest(req) ? 'https' : 'http';
    const host = req.headers['x-forwarded-host']?.toString().split(',')[0]?.trim() || req.headers.host || 'localhost:3000';
    const redirectUri = `${proto}://${host}/api/v1/auth/oidc/callback/${providerId}`;
    const authorizeBase =
      providerId === 'github'
        ? 'https://github.com/login/oauth/authorize'
        : providerId === 'google'
          ? 'https://accounts.google.com/o/oauth2/v2/auth'
          : `${(provider.issuerUrl ?? '').replace(/\/+$/, '')}/v1/authorize`;
    const url = new URL(authorizeBase);
    url.searchParams.set('client_id', provider.clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', providerId === 'github' ? 'read:user user:email' : 'openid email profile');
    url.searchParams.set('state', stateToken);
    res.json({ ok: true, provider: providerId, authorizationUrl: url.toString(), state: stateToken });
  });

  // Public single-use Team Invite acceptance endpoint
  router.post('/auth/accept-invite', (req, res) => {
    const rate = authLimiter.check(`accept-invite:${clientIp(req)}`, 15, 15 * 60_000);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      res.status(429).json({ error: 'Too many invite attempts. Try again later.' });
      return;
    }
    const inviteToken = str(req.body?.inviteToken ?? req.body?.token, 200);
    const name = str(req.body?.name, 120);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!inviteToken || name.length < 2 || password.length < 10) {
      res.status(400).json({ error: 'Invite token, full name (min 2 chars), and password (min 10 chars) are required' });
      return;
    }
    const tokenHash = createHash('sha256').update(inviteToken).digest('hex');
    const state = store.getState();
    const invite = state.teamInvites.find((inv) => inv.tokenHash === tokenHash);
    if (!invite || invite.status !== 'pending') {
      res.status(404).json({ error: 'Invite token is invalid or has already been used' });
      return;
    }
    if (Date.now() > new Date(invite.expiresAt).getTime()) {
      invite.status = 'expired';
      store.save();
      res.status(410).json({ error: 'Invite token has expired. Request a new invite from your workspace admin.' });
      return;
    }
    if (state.users.some((u) => u.email === invite.email)) {
      res.status(409).json({ error: 'An account with this email already exists. Sign in instead.' });
      return;
    }
    const created = store.createUser({ email: invite.email, name, password, role: invite.role });
    created.lastLoginAt = nowIso();
    invite.status = 'accepted';
    invite.acceptedAt = nowIso();
    store.save();

    const session = sessions.create(created.id);
    setSessionCookie(req, res, session.token);
    store.appendAudit({
      actorUserId: created.id,
      actorEmail: created.email,
      actorRole: created.role,
      action: 'auth:invite_accept',
      resourceType: 'invite',
      resourceId: invite.id,
      outcome: 'success',
      details: `Accepted team invite for ${created.email} (role=${created.role})`,
    });
    res.status(201).json({
      token: session.token,
      expiresAt: session.expiresAt,
      user: store.toPublicUser(created),
    });
  });

  router.post('/auth/claim', (req, res) => {
    const rate = authLimiter.check(`claim:${clientIp(req)}`, 10, 15 * 60_000);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      res.status(429).json({ error: 'Too many workspace claim attempts. Try again later.' });
      return;
    }

    const state = store.getState();
    if (state.users.length > 0) {
      res.status(409).json({ error: 'Workspace has already been initialized. Sign in with your account.' });
      return;
    }
    const email = str(req.body?.email, 160).toLowerCase();
    const name = str(req.body?.name, 120);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const orgName = str(req.body?.organizationName, 120);

    if (!email || !email.includes('@')) {
      res.status(400).json({ error: 'Valid work email is required' });
      return;
    }
    if (name.length < 2) {
      res.status(400).json({ error: 'Full name must be at least 2 characters' });
      return;
    }
    if (password.length < 10) {
      res.status(400).json({ error: 'Password must be at least 10 characters' });
      return;
    }

    if (orgName) {
      state.organization.name = orgName;
      state.organization.updatedAt = nowIso();
    }

    const owner = store.createUser({ email, name, password, role: 'owner' });
    owner.lastLoginAt = nowIso();
    store.save();

    const session = sessions.create(owner.id);
    store.appendAudit({
      actorUserId: owner.id,
      actorEmail: owner.email,
      actorRole: owner.role,
      action: 'workspace:claim',
      resourceType: 'organization',
      resourceId: state.organization.id,
      outcome: 'success',
      details: `Initialized AutCir workspace "${state.organization.name}" with owner ${owner.email}`,
    });

    setSessionCookie(req, res, session.token);
    res.status(201).json({
      token: session.token,
      expiresAt: session.expiresAt,
      user: store.toPublicUser(owner),
    });
  });

  router.post('/auth/login', (req, res) => {
    const state = store.getState();
    const email = str(req.body?.email, 160).toLowerCase();
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const envPasscode = process.env.AUTCIR_ADMIN_PASSCODE?.trim();

    const authKey = `login:${clientIp(req)}:${email || 'unknown'}`;
    const rate = authLimiter.check(authKey, 15, 15 * 60_000);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      res.status(429).json({ error: 'Account temporarily locked due to failed sign-in attempts. Try again later.' });
      return;
    }

    if (!email || !password) {
      res.status(400).json({ error: 'Email and password are required' });
      return;
    }

    let user = state.users.find((u) => u.email === email);

    // Optional server-side AUTCIR_ADMIN_PASSCODE override for emergency/bootstrap login.
    if (!user && envPasscode && timingSafeStringEqual(password, envPasscode) && state.users.length === 0) {
      user = store.createUser({
        email,
        name: email.split('@')[0] || 'Workspace Owner',
        password,
        role: 'owner',
      });
    } else if (user) {
      const passwordMatches =
        verifyPassword(password, user.passwordHash) ||
        (Boolean(envPasscode) && user.role === 'owner' && timingSafeStringEqual(password, envPasscode!));
      if (!passwordMatches || user.status !== 'active') {
        const failure = authLimiter.recordAuthFailure(authKey, 5, 15 * 60_000);
        store.appendAudit({
          actorUserId: user.id,
          actorEmail: user.email,
          actorRole: user.role,
          action: 'auth:login',
          resourceType: 'session',
          resourceId: user.id,
          outcome: 'denied',
          details: failure.locked
            ? 'Invalid password — temporary brute-force lockout engaged (5 consecutive failures)'
            : 'Invalid password or suspended account',
        });
        if (failure.locked) {
          res.setHeader('Retry-After', '900');
          res.status(429).json({ error: 'Too many failed login attempts. Account temporarily locked.' });
          return;
        }
        res.status(401).json({ error: 'Invalid credentials' });
        return;
      }
    } else {
      authLimiter.recordAuthFailure(authKey, 5, 15 * 60_000);
      res.status(401).json({ error: 'Invalid credentials' });
      return;
    }

    authLimiter.resetAuthFailures(authKey);
    user.lastLoginAt = nowIso();
    store.save();
    const session = sessions.create(user.id);
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'auth:login',
      resourceType: 'session',
      resourceId: user.id,
      outcome: 'success',
      details: 'Signed in via Bearer session',
    });

    setSessionCookie(req, res, session.token);
    res.json({
      token: session.token,
      expiresAt: session.expiresAt,
      user: store.toPublicUser(user),
    });
  });

  // HMAC-SHA256 Verified Webhook Receivers (fail closed when secret unset or signature invalid)
  router.post('/webhooks/github', (req: AuthedRequest, res) => {
    const secret = process.env.GITHUB_WEBHOOK_SECRET?.trim();
    if (!secret) {
      res.status(503).json({ error: 'GITHUB_WEBHOOK_SECRET is not configured on the server' });
      return;
    }
    const signature = req.headers['x-hub-signature-256'];
    const sigStr = Array.isArray(signature) ? signature[0] : signature;
    const raw = req.rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}), 'utf8');
    if (!verifyHmacSha256Signature(raw, secret, sigStr, 'sha256=')) {
      store.appendAudit({
        actorUserId: 'webhook:github',
        actorEmail: 'webhook@github.internal',
        actorRole: 'observer',
        action: 'webhook:github',
        resourceType: 'webhook',
        resourceId: 'github',
        outcome: 'denied',
        details: 'Rejected GitHub webhook with missing or invalid X-Hub-Signature-256',
      });
      res.status(401).json({ error: 'Invalid webhook signature' });
      return;
    }
    const eventName = str(req.headers['x-github-event'], 80) || 'unknown';
    const deliveryId = str(req.headers['x-github-delivery'], 80) || randomUUID().slice(0, 8);
    // Mark matching Project Intelligence indexes as stale on push / pull_request merge events
    const repoFullName = str(req.body?.repository?.full_name, 220).toLowerCase();
    if (
      repoFullName &&
      (eventName === 'push' ||
        eventName === 'pull_request' ||
        eventName === 'workflow_run' ||
        eventName === 'issues' ||
        eventName === 'check_run' ||
        eventName === 'check_suite')
    ) {
      const state = store.getState();
      if (eventName === 'push' || eventName === 'pull_request') {
        for (const repo of state.repositories) {
          if (repo.fullName.toLowerCase() === repoFullName && repo.indexStatus === 'indexed') {
            repo.indexStatus = 'stale';
          }
        }
        for (const idx of state.projectIndexes) {
          if (idx.repositoryFullName.toLowerCase() === repoFullName && idx.status === 'indexed') {
            idx.status = 'stale';
          }
        }
      }
      const conclusion = str(req.body?.workflow_run?.conclusion, 40);
      if (eventName === 'workflow_run' && (conclusion === 'failure' || conclusion === 'timed_out')) {
        ingestWebhookPortfolioSignal(store, {
          source: 'github_webhook',
          repositoryFullName: repoFullName,
          eventName: 'workflow_run_failure',
          severity: 'high',
          title: `GitHub Actions failed: ${str(req.body?.workflow_run?.name, 120) || 'CI Pipeline'}`,
          detail: `Webhook delivery ${deliveryId} reported workflow conclusion="${conclusion}".`,
        });
      } else if (eventName === 'push') {
        ingestWebhookPortfolioSignal(store, {
          source: 'github_webhook',
          repositoryFullName: repoFullName,
          eventName: 'push',
          severity: 'low',
          title: `Repository push received on ${repoFullName}`,
          detail: `Webhook delivery ${deliveryId} invalidated AST index and queued autonomous verification.`,
        });
      }

      // Bidirectional GitHub Webhook -> Herdr Session Synchronization (kepler/* branches & PRs)
      if (eventName === 'pull_request' && req.body?.pull_request) {
        const pr = req.body.pull_request as Record<string, unknown>;
        const headBranch = str((pr.head as Record<string, unknown> | undefined)?.ref, 160);
        const prNumber = typeof pr.number === 'number' ? pr.number : undefined;
        const prAction = str(req.body?.action, 40);
        const merged = Boolean(pr.merged);
        const prUrl = sanitizeHttpUrl(str(pr.html_url, 400));

        const matchingSessions = state.herdrSessions.filter(
          (s) =>
            (headBranch && s.branchName === headBranch) ||
            (prNumber !== undefined && s.prNumber === prNumber),
        );
        for (const sess of matchingSessions) {
          if (prUrl) sess.prUrl = prUrl;
          if (prNumber !== undefined) sess.prNumber = prNumber;
          if (merged) {
            sess.prMerged = true;
            sess.state = 'completed';
            sess.stoppedAt = sess.stoppedAt ?? nowIso();
          }
          sess.lastActivityAt = nowIso();
          sess.terminalBuffer.push({
            timestamp: nowIso(),
            stream: 'system',
            text: `[github-webhook] PR #${prNumber ?? '?'} ${merged ? 'MERGED' : prAction || 'updated'} on branch ${headBranch || sess.branchName || 'unknown'}.`,
          });
          if (sess.terminalBuffer.length > 200) sess.terminalBuffer = sess.terminalBuffer.slice(-200);

          // Auto-learning loop: capture merged PR lesson in Central Brain memory
          if (merged) {
            const lessonTs = nowIso();
            state.memoryEntries.unshift({
              id: `mem-${randomUUID().slice(0, 8)}`,
              scope: sess.projectId ? 'project' : 'organization',
              projectId: sess.projectId,
              verticalId: sess.verticalId,
              type: 'lesson_learned',
              title: `Merged PR #${prNumber ?? ''}: ${sess.title}`.slice(0, 120),
              content: `Branch ${headBranch || sess.branchName || 'kepler'} merged into ${repoFullName} via ${sess.cliName}. Task summary: ${sess.structuredEvidence?.summary || sess.title}.`,
              confidence: 0.92,
              source: `github:pr:${prNumber ?? deliveryId}`,
              author: 'webhook@github.internal',
              version: 1,
              status: 'active',
              evidenceRefs: prUrl ? [prUrl] : [],
              createdAt: lessonTs,
              updatedAt: lessonTs,
            });
          }
        }
        if (matchingSessions.length > 0) {
          store.save();
          realtimeBus.publish('herdr:updated', matchingSessions[0].id, {
            event: 'github_pr_sync',
            merged,
            prNumber,
          });
        }
      } else if ((eventName === 'check_run' || eventName === 'check_suite') && req.body) {
        const checkObj = (req.body.check_run ?? req.body.check_suite ?? {}) as Record<string, unknown>;
        const headBranch = str(
          (checkObj.check_suite as Record<string, unknown> | undefined)?.head_branch ?? checkObj.head_branch,
          160,
        );
        const conclusion = str(checkObj.conclusion, 40);
        const checkName = str(checkObj.name, 120) || 'CI Check';
        if (headBranch) {
          const matchingSessions = state.herdrSessions.filter((s) => s.branchName === headBranch);
          for (const sess of matchingSessions) {
            sess.lastActivityAt = nowIso();
            sess.terminalBuffer.push({
              timestamp: nowIso(),
              stream: conclusion === 'failure' ? 'stderr' : 'system',
              text: `[github-ci] ${checkName}: ${conclusion || str(checkObj.status, 40) || 'updated'} (${headBranch})`,
            });
            if (sess.terminalBuffer.length > 200) sess.terminalBuffer = sess.terminalBuffer.slice(-200);
            if (conclusion === 'failure') {
              void dispatchOperationalAlert(store, {
                severity: 'warning',
                category: 'github_ci_failed',
                title: `CI failed on ${headBranch} (${checkName})`,
                message: `Herdr session "${sess.title}" failed GitHub check "${checkName}" on ${repoFullName}.`,
                projectId: sess.projectId,
                sessionId: sess.id,
                url: sess.prUrl,
              });
            }
          }
          if (matchingSessions.length > 0) {
            store.save();
            realtimeBus.publish('herdr:updated', matchingSessions[0].id, {
              event: 'github_ci_sync',
              checkName,
              conclusion,
            });
          }
        }
      }
    }
    store.appendAudit({
      actorUserId: 'webhook:github',
      actorEmail: 'webhook@github.internal',
      actorRole: 'devops',
      action: 'webhook:github',
      resourceType: 'webhook',
      resourceId: deliveryId,
      outcome: 'success',
      details: `Verified GitHub webhook event "${eventName}" (delivery=${deliveryId}${repoFullName ? `, repo=${repoFullName}` : ''})`,
    });
    res.json({ ok: true, provider: 'github', event: eventName, deliveryId });
  });

  router.post('/webhooks/eros', (req: AuthedRequest, res) => {
    const secret = process.env.EROS_WEBHOOK_SECRET?.trim();
    if (!secret) {
      res.status(503).json({ error: 'EROS_WEBHOOK_SECRET is not configured on the server' });
      return;
    }
    const signature = req.headers['x-eros-signature-256'];
    const sigStr = Array.isArray(signature) ? signature[0] : signature;
    const raw = req.rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}), 'utf8');
    if (!verifyHmacSha256Signature(raw, secret, sigStr, 'sha256=')) {
      store.appendAudit({
        actorUserId: 'webhook:eros',
        actorEmail: 'webhook@eros.internal',
        actorRole: 'observer',
        action: 'webhook:eros',
        resourceType: 'webhook',
        resourceId: 'eros',
        outcome: 'denied',
        details: 'Rejected EROS webhook with missing or invalid X-EROS-Signature-256',
      });
      res.status(401).json({ error: 'Invalid webhook signature' });
      return;
    }
    const eventName = str(req.body?.event, 80) || 'eros.event';
    store.appendAudit({
      actorUserId: 'webhook:eros',
      actorEmail: 'webhook@eros.internal',
      actorRole: 'devops',
      action: 'webhook:eros',
      resourceType: 'webhook',
      resourceId: randomUUID().slice(0, 8),
      outcome: 'success',
      details: `Verified EROS webhook event "${eventName}"`,
    });
    res.json({ ok: true, provider: 'eros', event: eventName });
  });

  // Everything below requires valid Bearer authentication.
  router.use(authenticate);

  router.post('/auth/logout', (req: AuthedRequest, res) => {
    if (req.autcirToken) sessions.revoke(req.autcirToken);
    setSessionCookie(req, res, null);
    if (req.autcirUser) {
      store.appendAudit({
        actorUserId: req.autcirUser.id,
        actorEmail: req.autcirUser.email,
        actorRole: req.autcirUser.role,
        action: 'auth:logout',
        resourceType: 'session',
        resourceId: req.autcirUser.id,
        outcome: 'success',
        details: 'Signed out and revoked session token',
      });
    }
    res.json({ ok: true });
  });

  router.get('/auth/me', (req: AuthedRequest, res) => {
    const state = store.getState();
    res.json({
      user: store.toPublicUser(req.autcirUser!),
      organization: state.organization,
      teams: state.teams,
    });
  });

  // Team Invites (time-limited SHA-256 hashed single-use invite links)
  router.get('/auth/invites', requirePerm('governance:write', 'invite'), (_req, res) => {
    const state = store.getState();
    const now = Date.now();
    let changed = false;
    for (const inv of state.teamInvites) {
      if (inv.status === 'pending' && now > new Date(inv.expiresAt).getTime()) {
        inv.status = 'expired';
        changed = true;
      }
    }
    if (changed) store.save();
    res.json({
      invites: state.teamInvites.map(({ tokenHash: _th, ...pub }) => pub),
    });
  });

  router.post('/auth/invites', requirePerm('governance:write', 'invite'), (req: AuthedRequest, res) => {
    const actor = req.autcirUser!;
    const email = str(req.body?.email, 160).toLowerCase();
    const role = req.body?.role;
    const ttlHours = Math.max(1, Math.min(168, Number(req.body?.expiresInHours ?? 72)));
    if (!email || !email.includes('@')) {
      res.status(400).json({ error: 'Valid work email is required' });
      return;
    }
    if (!isValidRole(role) || role === 'owner') {
      res.status(400).json({ error: 'Valid non-owner role is required for team invites' });
      return;
    }
    const state = store.getState();
    if (state.users.some((u) => u.email === email)) {
      res.status(409).json({ error: 'User with this email already exists in the workspace' });
      return;
    }
    const rawInviteToken = `kpi_${randomBytes(24).toString('base64url')}`;
    const tokenHash = createHash('sha256').update(rawInviteToken).digest('hex');
    const createdAt = nowIso();
    const expiresAt = new Date(Date.now() + ttlHours * 3600_000).toISOString();
    const invite = {
      id: `inv-${randomUUID().slice(0, 8)}`,
      email,
      role,
      invitedByUserId: actor.id,
      invitedByEmail: actor.email,
      status: 'pending' as const,
      expiresAt,
      createdAt,
      tokenHash,
    };
    state.teamInvites.unshift(invite);
    store.save();
    store.appendAudit({
      actorUserId: actor.id,
      actorEmail: actor.email,
      actorRole: actor.role,
      action: 'auth:invite_create',
      resourceType: 'invite',
      resourceId: invite.id,
      outcome: 'success',
      details: `Created ${ttlHours}h team invite for ${email} (role=${role})`,
    });
    const { tokenHash: _th, ...publicInvite } = invite;
    res.status(201).json({
      invite: publicInvite,
      inviteToken: rawInviteToken,
    });
  });

  router.delete('/auth/invites/:id', requirePerm('governance:write', 'invite'), (req: AuthedRequest, res) => {
    const actor = req.autcirUser!;
    const id = paramStr(req.params.id);
    const state = store.getState();
    const invite = state.teamInvites.find((inv) => inv.id === id);
    if (!invite) {
      res.status(404).json({ error: 'Invite not found' });
      return;
    }
    invite.status = 'revoked';
    store.save();
    store.appendAudit({
      actorUserId: actor.id,
      actorEmail: actor.email,
      actorRole: actor.role,
      action: 'auth:invite_revoke',
      resourceType: 'invite',
      resourceId: invite.id,
      outcome: 'success',
      details: `Revoked team invite for ${invite.email}`,
    });
    res.json({ ok: true });
  });

  // Operator SQLite/State Backup Export (redacted of secrets/password hashes)
  router.post('/governance/backup', requirePerm('governance:write', 'backup'), (req: AuthedRequest, res) => {
    const actor = req.autcirUser!;
    const backup = store.exportBackupSnapshot();
    store.appendAudit({
      actorUserId: actor.id,
      actorEmail: actor.email,
      actorRole: actor.role,
      action: 'governance:backup_export',
      resourceType: 'storage',
      resourceId: backup.engine,
      outcome: 'success',
      details: `Exported redacted workspace backup (${backup.bytes} bytes, engine=${backup.engine})`,
    });
    res.json(backup);
  });

  // ---------------------------------------------------------------------------
  // Overview Aggregation (Scoped to Accessible Projects)
  // ---------------------------------------------------------------------------

  router.get('/overview', requirePerm('read', 'overview'), (req: AuthedRequest, res) => {
    const user = req.autcirUser!;
    const state = store.getState();
    const visibleProjects = state.projects.filter((p) => canAccessProject(user, p));
    const visibleRepos = state.repositories.filter((r) => canAccessProjectId(user, r.projectId));
    const visibleTasks = state.tasks.filter((t) => canAccessProjectId(user, t.projectId));
    const visibleRuns = state.runs.filter((r) => canAccessProjectId(user, r.projectId));
    const visibleApprovals = state.approvals.filter((a) => canAccessProjectId(user, a.projectId));
    const visibleIncidents = state.incidents.filter((i) => canAccessProjectId(user, i.projectId));
    const visibleNotifications = state.notifications.filter((n) => canAccessProjectId(user, n.projectId));

    const openPullRequests: OverviewSummary['openPullRequests'] = [];
    const recentDeployments: OverviewSummary['recentDeployments'] = [];
    let failedWorkflows = 0;

    for (const repo of visibleRepos) {
      if (!repo.snapshot) continue;
      for (const pr of repo.snapshot.pullRequests) {
        if (pr.state === 'open') {
          openPullRequests.push({ ...pr, repoFullName: repo.fullName, repositoryId: repo.id });
        }
      }
      for (const wf of repo.snapshot.workflowRuns) {
        recentDeployments.push({ ...wf, repoFullName: repo.fullName, repositoryId: repo.id });
        if (wf.conclusion === 'failure' || wf.conclusion === 'timed_out') failedWorkflows += 1;
      }
    }

    openPullRequests.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    recentDeployments.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    const pendingApprovals = visibleApprovals.filter((a) => a.status === 'pending');
    const activeIncidents = visibleIncidents.filter((i) => i.status !== 'resolved');
    const blockedTasks = visibleTasks.filter((t) => t.status === 'blocked');

    const summary: OverviewSummary = {
      counts: {
        activeProjects: visibleProjects.filter((p) => p.status === 'active').length,
        connectedRepositories: visibleRepos.length,
        openTasks: visibleTasks.filter((t) => t.status !== 'done').length,
        blockedTasks: blockedTasks.length,
        activeRuns: visibleRuns.filter((r) => r.status === 'running' || r.status === 'queued' || r.status === 'awaiting_approval').length,
        failedRuns: visibleRuns.filter((r) => r.status === 'failed').length,
        pendingApprovals: pendingApprovals.length,
        openPullRequests: openPullRequests.length,
        failedWorkflows,
        activeIncidents: activeIncidents.length,
        unreadNotifications: visibleNotifications.filter((n) => !n.read && !n.archived).length,
      },
      integrations: store.getPublicIntegrations(),
      pendingApprovals: pendingApprovals.slice(0, 8),
      activeIncidents: activeIncidents.slice(0, 6),
      recentRuns: visibleRuns.slice(0, 8),
      blockedTasks: blockedTasks.slice(0, 8),
      openPullRequests: openPullRequests.slice(0, 10),
      recentDeployments: recentDeployments.slice(0, 10),
      recentAudit: hasPermission(user.role, 'audit:read') ? state.auditLogs.slice(0, 10) : [],
    };

    res.json(summary);
  });

  // ---------------------------------------------------------------------------
  // Projects (with Resource-Level Membership Enforcement)
  // ---------------------------------------------------------------------------

  router.get('/projects', requirePerm('read', 'project'), (req: AuthedRequest, res) => {
    const user = req.autcirUser!;
    res.json({ projects: store.getState().projects.filter((p) => canAccessProject(user, p)) });
  });

  router.get('/projects/:id', requirePerm('read', 'project'), (req: AuthedRequest, res) => {
    const id = paramStr(req.params.id);
    const project = store.getState().projects.find((p) => p.id === id);
    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    if (!canAccessProject(req.autcirUser!, project)) {
      denyProjectAccess(req.autcirUser!, res, 'project', project.id, project.id);
      return;
    }
    res.json({ project });
  });

  router.get('/projects/:projectId/team', requirePerm('read', 'project'), async (req: AuthedRequest, res) => {
    const projectId = paramStr(req.params.projectId);
    const project = store.getState().projects.find((p) => p.id === projectId);
    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    if (!canAccessProject(req.autcirUser!, project)) {
      denyProjectAccess(req.autcirUser!, res, 'project', project.id, project.id);
      return;
    }
    const config = controlPlaneConfig();
    if (!config) {
      res.status(501).json({ error: 'control plane not configured' });
      return;
    }
    try {
      // Desktop and control-plane records are separate. The project name is the current
      // association key; provision the control-plane project/team on first access so owners can
      // configure a roster before they create their first run.
      const existingProjectId = await findControlPlaneProjectId(config, project.name);
      if (!existingProjectId && !hasPermission(req.autcirUser!.role, 'projects:write')) {
        res.status(404).json({ error: 'This project has no control-plane team yet. A project administrator must initialize it.' });
        return;
      }
      const controlPlaneProjectId = existingProjectId ?? (await resolveControlPlaneProjectOnce(config, project.name));
      const result = await getProjectTeamFromControlPlane(controlPlaneProjectId);
      if (!result) {
        res.status(501).json({ error: 'control plane not configured' });
        return;
      }
      res.status(result.status).json(result.body);
    } catch {
      res.status(502).json({ error: 'control plane unreachable' });
    }
  });

  // The whiteboard lives on the control plane, under the project of the same name.
  const onBoard = async (req: AuthedRequest, res: Response, call: (id: string) => Promise<unknown>): Promise<void> => {
    const project = store.getState().projects.find((item) => item.id === req.params.projectId);
    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    if (!canAccessProject(req.autcirUser!, project)) {
      denyProjectAccess(req.autcirUser!, res, 'project', project.id, project.id);
      return;
    }
    const config = controlPlaneConfig();
    if (!config) {
      res.status(501).json({ error: 'control plane not configured' });
      return;
    }
    try {
      res.json(await call(await resolveControlPlaneProjectOnce(config, project.name)));
    } catch (error) {
      const status = error instanceof ControlPlaneClientError ? error.status : undefined;
      res.status(status ?? 502).json({ error: error instanceof Error ? error.message : 'control plane unreachable' });
    }
  };
  const board = (req: AuthedRequest, res: Response): Promise<void> =>
    onBoard(req, res, (id) => controlPlaneClient.board(id, Number(req.query.since) || 0, req.method === 'PUT' ? req.body : undefined));
  // The chat menus: only what the control plane can really use.
  router.get('/orchestrator/options', requirePerm('read', 'project'), async (_req, res) => {
    if (!controlPlaneConfig()) {
      res.json({ models: [], default_model: null, efforts: [], agents: [], usage: [] });
      return;
    }
    try {
      res.json(await controlPlaneClient.chatOptions());
    } catch (error) {
      res.status(502).json({ error: error instanceof Error ? error.message : 'The control plane is unreachable' });
    }
  });
  router.get('/projects/:projectId/board', requirePerm('read', 'project'), board);
  router.put('/projects/:projectId/board', requirePerm('projects:write', 'project'), board);
  // Who else is looking: the name is the signed-in person's, never one the window sent.
  router.post('/projects/:projectId/board/presence', requirePerm('read', 'project'), (req: AuthedRequest, res) =>
    onBoard(req, res, (id) =>
      controlPlaneClient.boardPresence(id, {
        id: `${req.autcirUser!.id}:${str(req.body?.id, 16)}`,
        name: req.autcirUser!.name,
        page: str(req.body?.page, 40),
        x: typeof req.body?.x === 'number' ? req.body.x : null,
        y: typeof req.body?.y === 'number' ? req.body.y : null,
      }),
    ),
  );

  router.get('/team-agents', requirePerm('read', 'agent'), async (_req: AuthedRequest, res) => {
    const result = await getAgentsFromControlPlane();
    if (!result) return res.status(404).json({ error: 'no control plane' });
    return res.status(result.status).json(result.body);
  });

  // Install from the Market. The same slug updates the same agent.
  router.post('/team-agents', requirePerm('projects:write', 'project'), async (req: AuthedRequest, res) => {
    const name = str(req.body?.name, 100);
    const slug = str(req.body?.slug, 120);
    const instructions = typeof req.body?.instructions === 'string' ? req.body.instructions : '';
    if (!name || !slug.startsWith('catalog-')) {
      res.status(400).json({ error: 'name and slug required' });
      return;
    }
    try {
      res.json({ id: await controlPlaneClient.registerAgent({ name, slug, system_prompt: instructions }) });
    } catch (error) {
      res.status(502).json({ error: error instanceof Error ? error.message : 'could not install the agent' });
    }
  });

  router.delete('/team-agents/:id', requirePerm('projects:write', 'project'), async (req: AuthedRequest, res) => {
    const result = await deleteAgentFromControlPlane(paramStr(req.params.id));
    if (!result) return res.status(404).json({ error: 'no control plane' });
    return res.status(result.status).json(result.body);
  });

  router.put('/projects/:projectId/team', requirePerm('projects:write', 'project'), async (req: AuthedRequest, res) => {
    const projectId = paramStr(req.params.projectId);
    const project = store.getState().projects.find((item) => item.id === projectId);
    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    if (!canAccessProject(req.autcirUser!, project)) {
      denyProjectAccess(req.autcirUser!, res, 'project', project.id, project.id);
      return;
    }

    const rawMembers = req.body?.members;
    if (!Array.isArray(rawMembers) || rawMembers.length > 100) {
      res.status(400).json({ error: 'members must be an array with at most 100 entries' });
      return;
    }

    const roles = new Set(['coordinator', 'worker', 'reviewer', 'monitor']);
    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const members: Array<{
      agent_id: string;
      role: 'coordinator' | 'worker' | 'reviewer' | 'monitor';
      vertical: string;
      budget_limit_cents: number | null;
    }> = [];

    for (const raw of rawMembers) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        res.status(400).json({ error: 'each team member must be an object' });
        return;
      }
      const member = raw as Record<string, unknown>;
      const agentId = typeof member.agent_id === 'string' ? member.agent_id.trim() : '';
      const role = typeof member.role === 'string' ? member.role.trim() : '';
      const vertical = typeof member.vertical === 'string' ? member.vertical.trim().slice(0, 100) : '';
      const rawBudget = member.budget_limit_cents;
      const budget = rawBudget === null || rawBudget === undefined || rawBudget === ''
        ? null
        : Number(rawBudget);

      if (!uuidPattern.test(agentId) || !roles.has(role)) {
        res.status(400).json({ error: 'each member needs a valid control-plane agent id and supported role' });
        return;
      }
      if (budget !== null && (!Number.isSafeInteger(budget) || budget < 0)) {
        res.status(400).json({ error: 'budget_limit_cents must be null or a non-negative integer' });
        return;
      }
      members.push({
        agent_id: agentId,
        role: role as 'coordinator' | 'worker' | 'reviewer' | 'monitor',
        vertical,
        budget_limit_cents: budget,
      });
    }

    const config = controlPlaneConfig();
    if (!config) {
      res.status(501).json({ error: 'control plane not configured' });
      return;
    }

    try {
      // Never send the desktop's local prj-* id to PostgreSQL. Create the control-plane
      // project/team lazily when the owner opens Team Builder before the first run.
      const existingProjectId = await findControlPlaneProjectId(config, project.name);
      const controlPlaneProjectId = existingProjectId ?? (await resolveControlPlaneProjectOnce(config, project.name));
      const result = await updateProjectTeamInControlPlane(controlPlaneProjectId, {
        members,
        note: str(req.body?.note, 500) || 'Updated from Kepler Desktop',
      });
      if (!result) {
        res.status(501).json({ error: 'control plane not configured' });
        return;
      }
      if (result.status === 200) {
        store.appendAudit({
          actorUserId: req.autcirUser!.id,
          actorEmail: req.autcirUser!.email,
          actorRole: req.autcirUser!.role,
          action: 'project:team:update',
          resourceType: 'project',
          resourceId: project.id,
          outcome: 'success',
          details: `Created a new control-plane team version for ${project.key} with ${members.length} members`,
        });
      }
      res.status(result.status).json(result.body);
    } catch {
      res.status(502).json({ error: 'control plane unreachable' });
    }
  });

  router.post('/projects', requirePerm('projects:write', 'project'), (req: AuthedRequest, res) => {
    const user = req.autcirUser!;
    const name = str(req.body?.name, 100);
    const keyRaw = str(req.body?.key, 12).toUpperCase().replace(/[^A-Z0-9]/g, '');
    const description = str(req.body?.description, 1000);
    const environment =
      req.body?.environment === 'production' || req.body?.environment === 'staging' || req.body?.environment === 'development'
        ? req.body.environment
        : 'production';

    if (name.length < 2) {
      res.status(400).json({ error: 'Project name must be at least 2 characters' });
      return;
    }
    const key = keyRaw || name.slice(0, 4).toUpperCase().replace(/[^A-Z0-9]/g, '') || 'PRJ';
    const ts = nowIso();
    const extraMembers = Array.isArray(req.body?.memberIds)
      ? req.body.memberIds.filter((id: unknown): id is string => typeof id === 'string')
      : [];
    const memberIds = Array.from(new Set([user.id, ...extraMembers]));
    const project: Project = {
      id: `prj-${randomUUID().slice(0, 8)}`,
      organizationId: store.getState().organization.id,
      key,
      name,
      description,
      status: 'active',
      environment,
      ownerId: user.id,
      memberIds,
      createdAt: ts,
      updatedAt: ts,
    };
    store.getState().projects.unshift(project);
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'project:create',
      resourceType: 'project',
      resourceId: project.id,
      outcome: 'success',
      details: `Created project ${project.key} (${project.name})`,
    });
    res.status(201).json({ project });
  });

  router.patch('/projects/:id', requirePerm('projects:write', 'project'), (req: AuthedRequest, res) => {
    const id = paramStr(req.params.id);
    const project = store.getState().projects.find((p) => p.id === id);
    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    if (!canAccessProject(req.autcirUser!, project)) {
      denyProjectAccess(req.autcirUser!, res, 'project', project.id, project.id);
      return;
    }
    if (typeof req.body?.name === 'string' && req.body.name.trim().length >= 2) project.name = str(req.body.name, 100);
    if (typeof req.body?.description === 'string') project.description = str(req.body.description, 1000);
    if (req.body?.status === 'active' || req.body?.status === 'paused' || req.body?.status === 'archived') {
      project.status = req.body.status;
    }
    if (req.body?.environment === 'production' || req.body?.environment === 'staging' || req.body?.environment === 'development') {
      project.environment = req.body.environment;
    }
    project.updatedAt = nowIso();
    store.appendAudit({
      actorUserId: req.autcirUser!.id,
      actorEmail: req.autcirUser!.email,
      actorRole: req.autcirUser!.role,
      action: 'project:update',
      resourceType: 'project',
      resourceId: project.id,
      outcome: 'success',
      details: `Updated project ${project.key} (status=${project.status}, env=${project.environment})`,
    });
    res.json({ project });
  });

  router.post('/projects/:id/members', requirePerm('projects:write', 'project'), (req: AuthedRequest, res) => {
    const id = paramStr(req.params.id);
    const state = store.getState();
    const project = state.projects.find((p) => p.id === id);
    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    if (!canAccessProject(req.autcirUser!, project)) {
      denyProjectAccess(req.autcirUser!, res, 'project', project.id, project.id);
      return;
    }
    const targetUserId = str(req.body?.userId, 64);
    const targetUser = state.users.find((u) => u.id === targetUserId);
    if (!targetUser) {
      res.status(404).json({ error: 'User not found' });
      return;
    }
    if (!project.memberIds.includes(targetUser.id)) {
      project.memberIds.push(targetUser.id);
      project.updatedAt = nowIso();
    }
    store.appendAudit({
      actorUserId: req.autcirUser!.id,
      actorEmail: req.autcirUser!.email,
      actorRole: req.autcirUser!.role,
      action: 'project:member_add',
      resourceType: 'project',
      resourceId: project.id,
      outcome: 'success',
      details: `Assigned ${targetUser.email} to project ${project.key}`,
    });
    res.json({ project });
  });

  router.delete('/projects/:id/members/:userId', requirePerm('projects:write', 'project'), (req: AuthedRequest, res) => {
    const id = paramStr(req.params.id);
    const targetUserId = paramStr(req.params.userId);
    const project = store.getState().projects.find((p) => p.id === id);
    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    if (!canAccessProject(req.autcirUser!, project)) {
      denyProjectAccess(req.autcirUser!, res, 'project', project.id, project.id);
      return;
    }
    if (project.ownerId === targetUserId) {
      res.status(400).json({ error: 'Cannot remove the project owner' });
      return;
    }
    project.memberIds = project.memberIds.filter((m) => m !== targetUserId);
    project.updatedAt = nowIso();
    store.appendAudit({
      actorUserId: req.autcirUser!.id,
      actorEmail: req.autcirUser!.email,
      actorRole: req.autcirUser!.role,
      action: 'project:member_remove',
      resourceType: 'project',
      resourceId: project.id,
      outcome: 'success',
      details: `Removed user ${targetUserId} from project ${project.key}`,
    });
    res.json({ project });
  });

  router.delete('/projects/:id', requirePerm('projects:write', 'project'), (req: AuthedRequest, res) => {
    const id = paramStr(req.params.id);
    const state = store.getState();
    const idx = state.projects.findIndex((p) => p.id === id);
    if (idx === -1) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    const project = state.projects[idx];
    if (!canAccessProject(req.autcirUser!, project)) {
      denyProjectAccess(req.autcirUser!, res, 'project', project.id, project.id);
      return;
    }
    state.projects.splice(idx, 1);
    store.appendAudit({
      actorUserId: req.autcirUser!.id,
      actorEmail: req.autcirUser!.email,
      actorRole: req.autcirUser!.role,
      action: 'project:delete',
      resourceType: 'project',
      resourceId: project.id,
      outcome: 'success',
      details: `Deleted project ${project.key} (${project.name})`,
    });
    res.json({ ok: true });
  });

  // ---------------------------------------------------------------------------
  // Repositories (Live GitHub REST API Sync + Project Scope Enforcement)
  // ---------------------------------------------------------------------------

  router.get('/repositories', requirePerm('read', 'repository'), (req: AuthedRequest, res) => {
    const user = req.autcirUser!;
    res.json({ repositories: store.getState().repositories.filter((r) => canAccessProjectId(user, r.projectId)) });
  });

  router.get('/repositories/:id', requirePerm('read', 'repository'), (req: AuthedRequest, res) => {
    const id = paramStr(req.params.id);
    const repo = store.getState().repositories.find((r) => r.id === id);
    if (!repo) {
      res.status(404).json({ error: 'Repository not found' });
      return;
    }
    if (!canAccessProjectId(req.autcirUser!, repo.projectId)) {
      denyProjectAccess(req.autcirUser!, res, 'repository', repo.id, repo.projectId);
      return;
    }
    res.json({ repository: repo });
  });

  router.post('/repositories', requirePerm('repos:write', 'repository'), async (req: AuthedRequest, res) => {
    const user = req.autcirUser!;
    const slug = validateGitHubRepoSlug(str(req.body?.fullName, 220));
    const projectId = str(req.body?.projectId, 64);

    if (!slug) {
      res.status(400).json({ error: 'Valid GitHub repository (owner/repo) is required' });
      return;
    }
    const state = store.getState();
    const project = state.projects.find((p) => p.id === projectId);
    if (!project) {
      res.status(400).json({ error: 'Select an existing project to attach this repository' });
      return;
    }
    if (!canAccessProject(user, project)) {
      denyProjectAccess(user, res, 'repository', slug.fullName, project.id);
      return;
    }
    if (state.repositories.some((r) => r.fullName.toLowerCase() === slug.fullName.toLowerCase())) {
      res.status(409).json({ error: `Repository ${slug.fullName} is already connected` });
      return;
    }

    const token = store.getIntegrationSecret('github');
    const sync = await syncGitHubRepository(slug.fullName, token);
    const ts = nowIso();
    const safeSyncErr = sync.error ? redactSecrets(sync.error) : undefined;

    const repo: Repository = {
      id: `repo-${randomUUID().slice(0, 8)}`,
      projectId: project.id,
      provider: 'github',
      owner: slug.owner,
      name: slug.name,
      fullName: slug.fullName,
      defaultBranch: sync.defaultBranch || 'main',
      visibility: sync.visibility || 'public',
      url: sync.htmlUrl || `https://github.com/${slug.fullName}`,
      syncStatus: sync.ok ? 'synced' : 'error',
      lastSyncedAt: sync.ok ? ts : undefined,
      lastSyncError: sync.ok ? undefined : safeSyncErr,
      rateLimitRemaining: sync.rateLimitRemaining,
      snapshot: sync.snapshot ?? null,
      createdAt: ts,
      updatedAt: ts,
    };

    state.repositories.unshift(repo);
    const ghInt = state.integrations.find((i) => i.id === 'github');
    if (ghInt && sync.rateLimitRemaining !== undefined) {
      ghInt.rateLimitRemaining = sync.rateLimitRemaining;
      ghInt.lastCheckedAt = ts;
    }

    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'repository:connect',
      resourceType: 'repository',
      resourceId: repo.id,
      outcome: sync.ok ? 'success' : 'error',
      details: sync.ok
        ? `Connected and synced GitHub repository ${repo.fullName}`
        : `Connected ${repo.fullName} with sync error: ${safeSyncErr}`,
    });

    if (sync.ok && sync.snapshot) {
      const failedWf = sync.snapshot.workflowRuns.filter((w) => w.conclusion === 'failure');
      if (failedWf.length > 0) {
        store.addNotification({
          source: 'cicd',
          severity: 'warning',
          title: `${failedWf.length} failed workflow run(s) in ${repo.fullName}`,
          body: `Latest failing workflow: ${failedWf[0].name} on branch ${failedWf[0].branch}`,
          projectId: repo.projectId,
          entityType: 'repository',
          entityId: repo.id,
          mentionedUserIds: [],
        });
      }
    }

    res.status(201).json({ repository: repo });
  });

  router.post('/repositories/:id/sync', requirePerm('repos:sync', 'repository'), async (req: AuthedRequest, res) => {
    const id = paramStr(req.params.id);
    const repo = store.getState().repositories.find((r) => r.id === id);
    if (!repo) {
      res.status(404).json({ error: 'Repository not found' });
      return;
    }
    if (!canAccessProjectId(req.autcirUser!, repo.projectId)) {
      denyProjectAccess(req.autcirUser!, res, 'repository', repo.id, repo.projectId);
      return;
    }
    const token = store.getIntegrationSecret('github');
    const sync = await syncGitHubRepository(repo.fullName, token);
    const ts = nowIso();
    repo.syncStatus = sync.ok ? 'synced' : 'error';
    repo.updatedAt = ts;
    if (sync.rateLimitRemaining !== undefined) repo.rateLimitRemaining = sync.rateLimitRemaining;
    if (sync.ok && sync.snapshot) {
      repo.snapshot = sync.snapshot;
      repo.defaultBranch = sync.defaultBranch || repo.defaultBranch;
      repo.visibility = sync.visibility || repo.visibility;
      repo.lastSyncedAt = ts;
      repo.lastSyncError = undefined;
    } else {
      repo.lastSyncError = redactSecrets(sync.error || 'Sync failed');
    }
    store.appendAudit({
      actorUserId: req.autcirUser!.id,
      actorEmail: req.autcirUser!.email,
      actorRole: req.autcirUser!.role,
      action: 'repository:sync',
      resourceType: 'repository',
      resourceId: repo.id,
      outcome: sync.ok ? 'success' : 'error',
      details: sync.ok ? `Synced live GitHub data for ${repo.fullName}` : `Sync failed for ${repo.fullName}: ${repo.lastSyncError}`,
    });
    res.json({ repository: repo });
  });

  router.delete('/repositories/:id', requirePerm('repos:write', 'repository'), (req: AuthedRequest, res) => {
    const id = paramStr(req.params.id);
    const state = store.getState();
    const idx = state.repositories.findIndex((r) => r.id === id);
    if (idx === -1) {
      res.status(404).json({ error: 'Repository not found' });
      return;
    }
    const repo = state.repositories[idx];
    if (!canAccessProjectId(req.autcirUser!, repo.projectId)) {
      denyProjectAccess(req.autcirUser!, res, 'repository', repo.id, repo.projectId);
      return;
    }
    state.repositories.splice(idx, 1);
    store.appendAudit({
      actorUserId: req.autcirUser!.id,
      actorEmail: req.autcirUser!.email,
      actorRole: req.autcirUser!.role,
      action: 'repository:disconnect',
      resourceType: 'repository',
      resourceId: repo.id,
      outcome: 'success',
      details: `Disconnected repository ${repo.fullName}`,
    });
    res.json({ ok: true });
  });

  // ---------------------------------------------------------------------------
  // Engineering Tasks (with Project Scope Enforcement)
  // ---------------------------------------------------------------------------

  router.get('/tasks', requirePerm('read', 'task'), (req: AuthedRequest, res) => {
    const user = req.autcirUser!;
    res.json({ tasks: store.getState().tasks.filter((t) => canAccessProjectId(user, t.projectId)) });
  });

  router.get('/tasks/:id', requirePerm('read', 'task'), (req: AuthedRequest, res) => {
    const id = paramStr(req.params.id);
    const task = store.getState().tasks.find((t) => t.id === id);
    if (!task) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }
    if (!canAccessProjectId(req.autcirUser!, task.projectId)) {
      denyProjectAccess(req.autcirUser!, res, 'task', task.id, task.projectId);
      return;
    }
    res.json({ task });
  });

  router.post('/tasks', requirePerm('tasks:write', 'task'), (req: AuthedRequest, res) => {
    const user = req.autcirUser!;
    const title = str(req.body?.title, 200);
    const projectId = str(req.body?.projectId, 64);
    const state = store.getState();
    const project = state.projects.find((p) => p.id === projectId);

    if (title.length < 2) {
      res.status(400).json({ error: 'Task title must be at least 2 characters' });
      return;
    }
    if (!project) {
      res.status(400).json({ error: 'Valid projectId is required' });
      return;
    }
    if (!canAccessProject(user, project)) {
      denyProjectAccess(user, res, 'task', 'new', project.id);
      return;
    }

    const status: TaskStatus = VALID_TASK_STATUSES.includes(req.body?.status) ? req.body.status : 'todo';
    const priority: TaskPriority = VALID_TASK_PRIORITIES.includes(req.body?.priority) ? req.body.priority : 'medium';
    const ts = nowIso();
    const key = store.nextTaskKey(project.key);
    const task: Task = {
      id: `tsk-${randomUUID().slice(0, 8)}`,
      key,
      title,
      description: str(req.body?.description, 4000),
      projectId: project.id,
      repositoryId: str(req.body?.repositoryId, 64) || undefined,
      status,
      priority,
      assigneeUserId: str(req.body?.assigneeUserId, 64) || undefined,
      assigneeAgentId: str(req.body?.assigneeAgentId, 64) || undefined,
      dependencyTaskIds: Array.isArray(req.body?.dependencyTaskIds)
        ? req.body.dependencyTaskIds.filter((x: unknown): x is string => typeof x === 'string').slice(0, 20)
        : [],
      blockedReason: status === 'blocked' ? str(req.body?.blockedReason, 400) || undefined : undefined,
      blockedBy: status === 'blocked' ? str(req.body?.blockedBy, 120) || undefined : undefined,
      dueDate: str(req.body?.dueDate, 40) || undefined,
      linkedPrUrl: sanitizeHttpUrl(str(req.body?.linkedPrUrl, 300)),
      linkedRunIds: [],
      evidence: [],
      events: [{ id: `tev-${randomUUID().slice(0, 6)}`, timestamp: ts, actor: user.name, summary: `Created task ${key}` }],
      createdBy: user.id,
      createdAt: ts,
      updatedAt: ts,
    };
    // A sub-card is linked in the same request that creates it, so a second one cannot drop the first.
    const parentId = str(req.body?.parentId, 64);
    const parent = state.tasks.find((t) => t.id === parentId && t.projectId === project.id);
    if (parentId && !parent) {
      res.status(400).json({ error: 'parentId is not a card of this project' });
      return;
    }
    state.tasks.unshift(task);
    if (parent) {
      parent.dependencyTaskIds = [...parent.dependencyTaskIds, task.id].slice(-20);
      parent.updatedAt = ts;
    }
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'task:create',
      resourceType: 'task',
      resourceId: task.id,
      outcome: 'success',
      details: `Created engineering task ${task.key}: ${task.title}`,
    });
    if (task.assigneeUserId && task.assigneeUserId !== user.id) {
      store.addNotification({
        source: 'system',
        severity: task.priority === 'critical' ? 'critical' : 'info',
        title: `Assigned ${task.key}: ${task.title}`,
        body: `Assigned by ${user.name} (${task.priority} priority)`,
        projectId: task.projectId,
        entityType: 'task',
        entityId: task.id,
        assignedUserId: task.assigneeUserId,
        mentionedUserIds: [],
      });
    }
    res.status(201).json({ task });
  });

  router.patch('/tasks/:id', requirePerm('tasks:write', 'task'), (req: AuthedRequest, res) => {
    const id = paramStr(req.params.id);
    const task = store.getState().tasks.find((t) => t.id === id);
    if (!task) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }
    if (!canAccessProjectId(req.autcirUser!, task.projectId)) {
      denyProjectAccess(req.autcirUser!, res, 'task', task.id, task.projectId);
      return;
    }
    const changes: string[] = [];
    if (typeof req.body?.title === 'string' && req.body.title.trim().length >= 2) {
      task.title = str(req.body.title, 200);
      changes.push('title');
    }
    if (typeof req.body?.description === 'string') {
      task.description = str(req.body.description, 4000);
    }
    if (VALID_TASK_STATUSES.includes(req.body?.status) && req.body.status !== task.status) {
      changes.push(`status ${task.status} -> ${req.body.status}`);
      task.status = req.body.status;
    }
    if (VALID_TASK_PRIORITIES.includes(req.body?.priority) && req.body.priority !== task.priority) {
      changes.push(`priority ${task.priority} -> ${req.body.priority}`);
      task.priority = req.body.priority;
    }
    if ('assigneeUserId' in (req.body ?? {})) {
      task.assigneeUserId = str(req.body.assigneeUserId, 64) || undefined;
    }
    if ('assigneeAgentId' in (req.body ?? {})) {
      task.assigneeAgentId = str(req.body.assigneeAgentId, 64) || undefined;
    }
    if ('blockedReason' in (req.body ?? {})) {
      task.blockedReason = str(req.body.blockedReason, 400) || undefined;
    }
    if ('blockedBy' in (req.body ?? {})) {
      task.blockedBy = str(req.body.blockedBy, 120) || undefined;
    }
    if ('dueDate' in (req.body ?? {})) {
      task.dueDate = str(req.body.dueDate, 40) || undefined;
    }
    if ('linkedPrUrl' in (req.body ?? {})) {
      task.linkedPrUrl = sanitizeHttpUrl(str(req.body.linkedPrUrl, 300));
    }
    if (Array.isArray(req.body?.dependencyTaskIds)) {
      // Only other cards of the same project.
      const mine = new Set(store.getState().tasks.filter((t) => t.projectId === task.projectId && t.id !== task.id).map((t) => t.id));
      task.dependencyTaskIds = req.body.dependencyTaskIds.filter((x: unknown): x is string => typeof x === 'string' && mine.has(x)).slice(0, 20);
      changes.push('sub-cards');
    }
    if (typeof req.body?.addEvidence === 'string' && req.body.addEvidence.trim()) {
      task.evidence.push(str(req.body.addEvidence, 500));
      changes.push('evidence added');
    }

    const ts = nowIso();
    task.updatedAt = ts;
    if (changes.length > 0) {
      task.events.unshift({
        id: `tev-${randomUUID().slice(0, 6)}`,
        timestamp: ts,
        actor: req.autcirUser!.name,
        summary: changes.join(', '),
      });
    }
    store.appendAudit({
      actorUserId: req.autcirUser!.id,
      actorEmail: req.autcirUser!.email,
      actorRole: req.autcirUser!.role,
      action: 'task:update',
      resourceType: 'task',
      resourceId: task.id,
      outcome: 'success',
      details: `Updated ${task.key}: ${changes.join(', ') || 'metadata'}`,
    });
    res.json({ task });
  });

  router.delete('/tasks/:id', requirePerm('tasks:write', 'task'), (req: AuthedRequest, res) => {
    const id = paramStr(req.params.id);
    const state = store.getState();
    const idx = state.tasks.findIndex((t) => t.id === id);
    if (idx === -1) {
      res.status(404).json({ error: 'Task not found' });
      return;
    }
    const task = state.tasks[idx];
    if (!canAccessProjectId(req.autcirUser!, task.projectId)) {
      denyProjectAccess(req.autcirUser!, res, 'task', task.id, task.projectId);
      return;
    }
    state.tasks.splice(idx, 1);
    store.appendAudit({
      actorUserId: req.autcirUser!.id,
      actorEmail: req.autcirUser!.email,
      actorRole: req.autcirUser!.role,
      action: 'task:delete',
      resourceType: 'task',
      resourceId: task.id,
      outcome: 'success',
      details: `Deleted task ${task.key}: ${task.title}`,
    });
    res.json({ ok: true });
  });

  // ---------------------------------------------------------------------------
  // Agents Registry & Runs Supervision
  // ---------------------------------------------------------------------------

  router.get('/agents', requirePerm('read', 'agent'), (req: AuthedRequest, res) => {
    const user = req.autcirUser!;
    res.json({ agents: store.getState().agents.filter((a) => canAccessProjectId(user, a.assignedProjectId)) });
  });

  router.post('/agents', requirePerm('runs:manage', 'agent'), (req: AuthedRequest, res) => {
    const user = req.autcirUser!;
    const name = str(req.body?.name, 100);
    const provider: AgentProvider = VALID_AGENT_PROVIDERS.includes(req.body?.provider) ? req.body.provider : 'openhands';
    const type: AgentType = VALID_AGENT_TYPES.includes(req.body?.type) ? req.body.type : 'coding';
    const model = str(req.body?.model, 100) || 'unspecified';
    const endpointRaw = str(req.body?.endpointUrl, 300);
    const assignedProjectId = str(req.body?.assignedProjectId, 64) || undefined;

    if (name.length < 2) {
      res.status(400).json({ error: 'Agent name must be at least 2 characters' });
      return;
    }
    if (assignedProjectId && !canAccessProjectId(user, assignedProjectId)) {
      denyProjectAccess(user, res, 'agent', 'new', assignedProjectId);
      return;
    }
    if (endpointRaw) {
      const check = validateExternalUrl(endpointRaw);
      if (!check.ok) {
        res.status(400).json({ error: check.error });
        return;
      }
    }

    const integration = store.getState().integrations.find((i) => i.id === provider);
    const isNotImpl = provider === 'claude_code' || provider === 'codex' || integration?.status === 'not_implemented';
    const ts = nowIso();
    const agent: Agent = {
      id: `agt-${randomUUID().slice(0, 8)}`,
      name,
      type,
      provider,
      adapterStatus: integration?.status ?? 'unconfigured',
      model,
      capabilities: Array.isArray(req.body?.capabilities)
        ? req.body.capabilities.filter((x: unknown): x is string => typeof x === 'string').slice(0, 12)
        : ['supervision'],
      supportedTools: Array.isArray(req.body?.supportedTools)
        ? req.body.supportedTools.filter((x: unknown): x is string => typeof x === 'string').slice(0, 20)
        : [],
      assignedVerticalIds: Array.isArray(req.body?.assignedVerticalIds)
        ? req.body.assignedVerticalIds.filter((x: unknown): x is string => typeof x === 'string').slice(0, 12)
        : [],
      assignedSkillSlugs: Array.isArray(req.body?.assignedSkillSlugs)
        ? req.body.assignedSkillSlugs.filter((x: unknown): x is string => typeof x === 'string').slice(0, 40)
        : [],
      assignedMcpServerIds: Array.isArray(req.body?.assignedMcpServerIds)
        ? req.body.assignedMcpServerIds.filter((x: unknown): x is string => typeof x === 'string').slice(0, 20)
        : [],
      assignedPluginIds: Array.isArray(req.body?.assignedPluginIds)
        ? req.body.assignedPluginIds.filter((x: unknown): x is string => typeof x === 'string').slice(0, 20)
        : [],
      preferredCliId: str(req.body?.preferredCliId, 60) || undefined,
      maxConcurrentRuns:
        Number.isFinite(Number(req.body?.maxConcurrentRuns)) && Number(req.body?.maxConcurrentRuns) >= 1
          ? Math.min(10, Math.floor(Number(req.body?.maxConcurrentRuns)))
          : undefined,
      maxCostPerRunUsd:
        Number.isFinite(Number(req.body?.maxCostPerRunUsd)) && Number(req.body?.maxCostPerRunUsd) > 0
          ? Math.min(500, Number(req.body?.maxCostPerRunUsd))
          : undefined,
      systemPrompt: str(req.body?.systemPrompt, 4000) || undefined,
      projectPermissions: Array.isArray(req.body?.projectPermissions)
        ? req.body.projectPermissions.filter((x: unknown): x is string => typeof x === 'string').slice(0, 20)
        : assignedProjectId
          ? [assignedProjectId]
          : [],
      repositoryPermissions: Array.isArray(req.body?.repositoryPermissions)
        ? req.body.repositoryPermissions.filter((x: unknown): x is string => typeof x === 'string').slice(0, 30)
        : [],
      availability: isNotImpl ? 'not_implemented' : integration?.status === 'connected' ? 'available' : 'offline',
      usage: { totalTokens: 0, totalInputTokens: 0, totalOutputTokens: 0 },
      status: integration?.status === 'connected' ? 'idle' : 'offline',
      assignedProjectId,
      assignedTaskId: str(req.body?.assignedTaskId, 64) || undefined,
      endpointUrl: endpointRaw || integration?.endpointUrl,
      totalCostUsd: 0,
      totalRuns: 0,
      createdAt: ts,
      updatedAt: ts,
    };
    store.getState().agents.unshift(agent);
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'agent:register',
      resourceType: 'agent',
      resourceId: agent.id,
      outcome: 'success',
      details: `Registered agent "${agent.name}" (provider=${agent.provider}, adapterStatus=${agent.adapterStatus}, verticals=${agent.assignedVerticalIds.join(',') || 'none'})`,
    });
    res.status(201).json({ agent });
  });

  router.patch('/agents/:id', requirePerm('runs:manage', 'agent'), (req: AuthedRequest, res) => {
    const id = paramStr(req.params.id);
    const agent = store.getState().agents.find((a) => a.id === id);
    if (!agent) {
      res.status(404).json({ error: 'Agent not found' });
      return;
    }
    if (!canAccessProjectId(req.autcirUser!, agent.assignedProjectId)) {
      denyProjectAccess(req.autcirUser!, res, 'agent', agent.id, agent.assignedProjectId);
      return;
    }
    if (typeof req.body?.name === 'string' && req.body.name.trim().length >= 2) agent.name = str(req.body.name, 100);
    if (typeof req.body?.model === 'string' && req.body.model.trim()) agent.model = str(req.body.model, 100);
    if (Array.isArray(req.body?.supportedTools)) {
      agent.supportedTools = req.body.supportedTools.filter((x: unknown): x is string => typeof x === 'string').slice(0, 20);
    }
    if (Array.isArray(req.body?.assignedVerticalIds)) {
      agent.assignedVerticalIds = req.body.assignedVerticalIds.filter((x: unknown): x is string => typeof x === 'string').slice(0, 12);
    }
    if (Array.isArray(req.body?.assignedSkillSlugs)) {
      agent.assignedSkillSlugs = req.body.assignedSkillSlugs.filter((x: unknown): x is string => typeof x === 'string').slice(0, 40);
    }
    if (Array.isArray(req.body?.assignedMcpServerIds)) {
      agent.assignedMcpServerIds = req.body.assignedMcpServerIds.filter((x: unknown): x is string => typeof x === 'string').slice(0, 20);
    }
    if (Array.isArray(req.body?.assignedPluginIds)) {
      agent.assignedPluginIds = req.body.assignedPluginIds.filter((x: unknown): x is string => typeof x === 'string').slice(0, 20);
    }
    if (typeof req.body?.preferredCliId === 'string') {
      agent.preferredCliId = str(req.body.preferredCliId, 60) || undefined;
    }
    if (req.body?.maxConcurrentRuns !== undefined) {
      const n = Number(req.body.maxConcurrentRuns);
      agent.maxConcurrentRuns = Number.isFinite(n) && n >= 1 ? Math.min(10, Math.floor(n)) : undefined;
    }
    if (req.body?.maxCostPerRunUsd !== undefined) {
      const c = Number(req.body.maxCostPerRunUsd);
      agent.maxCostPerRunUsd = Number.isFinite(c) && c > 0 ? Math.min(500, c) : undefined;
    }
    if (typeof req.body?.systemPrompt === 'string') {
      agent.systemPrompt = str(req.body.systemPrompt, 4000) || undefined;
    }
    if (Array.isArray(req.body?.projectPermissions)) {
      agent.projectPermissions = req.body.projectPermissions.filter((x: unknown): x is string => typeof x === 'string').slice(0, 20);
    }
    if (Array.isArray(req.body?.repositoryPermissions)) {
      agent.repositoryPermissions = req.body.repositoryPermissions.filter((x: unknown): x is string => typeof x === 'string').slice(0, 30);
    }
    if (
      req.body?.availability === 'available' ||
      req.body?.availability === 'busy' ||
      req.body?.availability === 'degraded' ||
      req.body?.availability === 'offline'
    ) {
      if (agent.provider !== 'claude_code' && agent.provider !== 'codex') {
        agent.availability = req.body.availability;
      }
    }
    agent.updatedAt = nowIso();
    store.appendAudit({
      actorUserId: req.autcirUser!.id,
      actorEmail: req.autcirUser!.email,
      actorRole: req.autcirUser!.role,
      action: 'agent:update',
      resourceType: 'agent',
      resourceId: agent.id,
      outcome: 'success',
      details: `Updated agent "${agent.name}" (verticals=${agent.assignedVerticalIds.join(',') || 'none'}, availability=${agent.availability})`,
    });
    res.json({ agent });
  });

  router.delete('/agents/:id', requirePerm('runs:manage', 'agent'), (req: AuthedRequest, res) => {
    const id = paramStr(req.params.id);
    const state = store.getState();
    const idx = state.agents.findIndex((a) => a.id === id);
    if (idx === -1) {
      res.status(404).json({ error: 'Agent not found' });
      return;
    }
    const agent = state.agents[idx];
    if (!canAccessProjectId(req.autcirUser!, agent.assignedProjectId)) {
      denyProjectAccess(req.autcirUser!, res, 'agent', agent.id, agent.assignedProjectId);
      return;
    }
    state.agents.splice(idx, 1);
    store.appendAudit({
      actorUserId: req.autcirUser!.id,
      actorEmail: req.autcirUser!.email,
      actorRole: req.autcirUser!.role,
      action: 'agent:delete',
      resourceType: 'agent',
      resourceId: agent.id,
      outcome: 'success',
      details: `Removed agent "${agent.name}" (${agent.provider})`,
    });
    res.json({ ok: true });
  });

  router.get('/runs', requirePerm('read', 'run'), (req: AuthedRequest, res) => {
    const user = req.autcirUser!;
    res.json({ runs: store.getState().runs.filter((r) => canAccessProjectId(user, r.projectId)) });
  });

  router.get('/runs/:id', requirePerm('read', 'run'), (req: AuthedRequest, res) => {
    const id = paramStr(req.params.id);
    const run = store.getState().runs.find((r) => r.id === id);
    if (!run) {
      res.status(404).json({ error: 'Run not found' });
      return;
    }
    if (!canAccessProjectId(req.autcirUser!, run.projectId)) {
      denyProjectAccess(req.autcirUser!, res, 'run', run.id, run.projectId);
      return;
    }
    res.json({ run });
  });

  router.post('/runs', requirePerm('runs:manage', 'run'), async (req: AuthedRequest, res) => {
    const user = req.autcirUser!;
    const state = store.getState();
    const agentId = str(req.body?.agentId, 64);
    const summary = str(req.body?.summary, 600);
    const agent = state.agents.find((a) => a.id === agentId);

    if (!agent) {
      res.status(400).json({ error: 'Select a registered agent first' });
      return;
    }
    if (summary.length < 3) {
      res.status(400).json({ error: 'Run objective / prompt summary is required' });
      return;
    }
    if (agent.provider === 'claude_code' || agent.provider === 'codex') {
      res.status(501).json({
        error: `Adapter "${agent.provider}" is currently NOT IMPLEMENTED. Configure OpenHands Agent Server or EROS Control Plane to execute runs.`,
      });
      return;
    }

    const repo = state.repositories.find((r) => r.id === str(req.body?.repositoryId, 64));
    const targetProjectId = str(req.body?.projectId, 64) || agent.assignedProjectId || repo?.projectId;
    if (targetProjectId && !canAccessProjectId(user, targetProjectId)) {
      denyProjectAccess(user, res, 'run', 'new', targetProjectId);
      return;
    }

    const branch = str(req.body?.branch, 120) || repo?.defaultBranch;
    const taskId = str(req.body?.taskId, 64) || undefined;
    const ts = nowIso();

    let status: RunStatus = 'queued';
    let externalRunId: string | undefined;
    let workspaceUrl: string | undefined;
    const events: AgentRun['events'] = [
      { id: `rev-${randomUUID().slice(0, 6)}`, timestamp: ts, level: 'info', step: 'dispatch', message: `Run requested by ${user.name}` },
    ];
    const logs: string[] = [`[${ts}] Dispatching via provider=${agent.provider}`];

    if (agent.provider === 'openhands') {
      const ohInt = state.integrations.find((i) => i.id === 'openhands');
      const endpoint = agent.endpointUrl || ohInt?.endpointUrl;
      const apiKey = store.getIntegrationSecret('openhands');
      if (!endpoint) {
        status = 'failed';
        events.push({
          id: `rev-${randomUUID().slice(0, 6)}`,
          timestamp: nowIso(),
          level: 'error',
          step: 'adapter',
          message: 'OpenHands Agent Server URL is unconfigured. Configure it in Team & Integrations before dispatching.',
        });
        logs.push('ERROR: OpenHands endpoint URL not configured.');
      } else {
        const dispatch = await dispatchOpenHandsRun(endpoint, apiKey, {
          prompt: summary,
          repository: repo?.fullName,
          branch,
        });
        if (dispatch.ok) {
          status = 'running';
          externalRunId = dispatch.externalRunId;
          workspaceUrl = dispatch.workspaceUrl;
          events.push({
            id: `rev-${randomUUID().slice(0, 6)}`,
            timestamp: nowIso(),
            level: 'info',
            step: 'openhands',
            message: `Accepted by OpenHands Agent Server (externalId=${externalRunId || 'assigned'})`,
          });
          logs.push(`OpenHands run started: ${workspaceUrl || externalRunId || 'active'}`);
        } else {
          status = 'failed';
          const safeErr = redactSecrets(dispatch.error || 'OpenHands dispatch failed');
          events.push({
            id: `rev-${randomUUID().slice(0, 6)}`,
            timestamp: nowIso(),
            level: 'error',
            step: 'openhands',
            message: safeErr,
          });
          logs.push(`ERROR: ${safeErr}`);
        }
      }
    } else if (agent.provider === 'eros') {
      const erosInt = state.integrations.find((i) => i.id === 'eros');
      if (!erosInt?.endpointUrl) {
        status = 'awaiting_approval';
        events.push({
          id: `rev-${randomUUID().slice(0, 6)}`,
          timestamp: nowIso(),
          level: 'warn',
          step: 'eros',
          message: 'EROS Control Plane endpoint is unconfigured; run queued locally awaiting configuration or human sign-off.',
        });
      }
    }

    const run: AgentRun = {
      id: `run-${randomUUID().slice(0, 8)}`,
      externalRunId,
      projectId: targetProjectId,
      repositoryId: repo?.id,
      branch,
      agentId: agent.id,
      taskId,
      provider: agent.provider,
      status,
      summary,
      startedAt: ts,
      endedAt: status === 'failed' ? nowIso() : undefined,
      durationMs: status === 'failed' ? 0 : undefined,
      costUsd: 0,
      workspaceUrl,
      events,
      logs,
      evidence: [],
      triggeredBy: user.email,
    };

    state.runs.unshift(run);
    agent.totalRuns += 1;
    agent.currentRunId = status === 'running' ? run.id : undefined;
    agent.status = status === 'running' ? 'running' : status === 'failed' ? 'error' : 'awaiting_approval';
    agent.lastActivityAt = ts;
    agent.lastError = status === 'failed' ? redactSecrets(events[events.length - 1]?.message || '') : undefined;
    agent.updatedAt = ts;

    if (taskId) {
      const task = state.tasks.find((t) => t.id === taskId);
      if (task && canAccessProjectId(user, task.projectId) && !task.linkedRunIds.includes(run.id)) {
        task.linkedRunIds.unshift(run.id);
      }
    }

    if (status === 'failed') {
      store.addNotification({
        source: 'agent',
        severity: 'critical',
        title: `Run ${run.id} failed (${agent.name})`,
        body: agent.lastError || 'Execution dispatch failed',
        projectId: run.projectId,
        entityType: 'run',
        entityId: run.id,
        mentionedUserIds: [],
      });
    }

    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'run:dispatch',
      resourceType: 'run',
      resourceId: run.id,
      outcome: status === 'failed' ? 'error' : 'success',
      details: `Dispatched run ${run.id} to ${agent.name} (${agent.provider}) -> status=${status}`,
    });

    res.status(201).json({ run });
  });

  router.post('/runs/:id/stop', requirePerm('runs:manage', 'run'), async (req: AuthedRequest, res) => {
    const id = paramStr(req.params.id);
    const state = store.getState();
    const run = state.runs.find((r) => r.id === id);
    if (!run) {
      res.status(404).json({ error: 'Run not found' });
      return;
    }
    if (!canAccessProjectId(req.autcirUser!, run.projectId)) {
      denyProjectAccess(req.autcirUser!, res, 'run', run.id, run.projectId);
      return;
    }

    if (run.provider === 'openhands' && run.externalRunId) {
      const ohInt = state.integrations.find((i) => i.id === 'openhands');
      if (ohInt?.endpointUrl) {
        await stopOpenHandsRun(ohInt.endpointUrl, store.getIntegrationSecret('openhands'), run.externalRunId);
      }
    }

    const ts = nowIso();
    run.status = 'stopped';
    run.endedAt = ts;
    run.durationMs = Math.max(0, new Date(ts).getTime() - new Date(run.startedAt).getTime());
    run.events.unshift({
      id: `rev-${randomUUID().slice(0, 6)}`,
      timestamp: ts,
      level: 'warn',
      step: 'stop',
      message: `Stopped by ${req.autcirUser!.name}`,
    });

    const agent = state.agents.find((a) => a.id === run.agentId);
    if (agent && agent.currentRunId === run.id) {
      agent.currentRunId = undefined;
      agent.status = 'idle';
      agent.updatedAt = ts;
    }

    store.appendAudit({
      actorUserId: req.autcirUser!.id,
      actorEmail: req.autcirUser!.email,
      actorRole: req.autcirUser!.role,
      action: 'run:stop',
      resourceType: 'run',
      resourceId: run.id,
      outcome: 'success',
      details: `Stopped agent run ${run.id}`,
    });
    res.json({ run });
  });

  router.patch('/runs/:id', requirePerm('runs:manage', 'run'), (req: AuthedRequest, res) => {
    const id = paramStr(req.params.id);
    const run = store.getState().runs.find((r) => r.id === id);
    if (!run) {
      res.status(404).json({ error: 'Run not found' });
      return;
    }
    if (!canAccessProjectId(req.autcirUser!, run.projectId)) {
      denyProjectAccess(req.autcirUser!, res, 'run', run.id, run.projectId);
      return;
    }
    if (VALID_RUN_STATUSES.includes(req.body?.status)) {
      run.status = req.body.status;
      if (run.status === 'succeeded' || run.status === 'failed' || run.status === 'stopped') {
        run.endedAt = nowIso();
        run.durationMs = Math.max(0, new Date(run.endedAt).getTime() - new Date(run.startedAt).getTime());
      }
    }
    if (typeof req.body?.prUrl === 'string') {
      run.prUrl = sanitizeHttpUrl(req.body.prUrl);
    }
    if (typeof req.body?.note === 'string' && req.body.note.trim()) {
      run.events.unshift({
        id: `rev-${randomUUID().slice(0, 6)}`,
        timestamp: nowIso(),
        level: 'info',
        message: redactSecrets(str(req.body.note, 500)),
      });
    }
    store.save();
    res.json({ run });
  });

  // ---------------------------------------------------------------------------
  // Human-in-the-Loop Approvals (Backend RBAC + Project Scope Enforced)
  // ---------------------------------------------------------------------------

  router.get('/approvals', requirePerm('read', 'approval'), (req: AuthedRequest, res) => {
    const user = req.autcirUser!;
    res.json({ approvals: store.getState().approvals.filter((a) => canAccessProjectId(user, a.projectId)) });
  });

  router.get('/approvals/:id', requirePerm('read', 'approval'), (req: AuthedRequest, res) => {
    const id = paramStr(req.params.id);
    const approval = store.getState().approvals.find((a) => a.id === id);
    if (!approval) {
      res.status(404).json({ error: 'Approval request not found' });
      return;
    }
    if (!canAccessProjectId(req.autcirUser!, approval.projectId)) {
      denyProjectAccess(req.autcirUser!, res, 'approval', approval.id, approval.projectId);
      return;
    }
    res.json({ approval });
  });

  router.post('/approvals', requirePerm('approvals:request', 'approval'), (req: AuthedRequest, res) => {
    const user = req.autcirUser!;
    const title = str(req.body?.title, 200);
    const resource = str(req.body?.resource, 240);
    const projectId = str(req.body?.projectId, 64) || undefined;
    const type: ApprovalType = VALID_APPROVAL_TYPES.includes(req.body?.type) ? req.body.type : 'plan';
    const riskLevel: RiskLevel = VALID_RISKS.includes(req.body?.riskLevel) ? req.body.riskLevel : 'medium';

    if (title.length < 3 || resource.length < 2) {
      res.status(400).json({ error: 'Title and target resource are required' });
      return;
    }
    if (projectId && !canAccessProjectId(user, projectId)) {
      denyProjectAccess(user, res, 'approval', 'new', projectId);
      return;
    }

    const ts = nowIso();
    const approval: Approval = {
      id: `apr-${randomUUID().slice(0, 8)}`,
      type,
      title,
      requesterName: str(req.body?.requesterName, 100) || user.name,
      requesterType: req.body?.requesterType === 'agent' ? 'agent' : 'user',
      requesterUserId: user.id,
      projectId,
      repositoryId: str(req.body?.repositoryId, 64) || undefined,
      runId: str(req.body?.runId, 64) || undefined,
      taskId: str(req.body?.taskId, 64) || undefined,
      resource,
      riskLevel,
      context: str(req.body?.context, 2000),
      rationale: str(req.body?.rationale, 2000),
      evidence: Array.isArray(req.body?.evidence)
        ? req.body.evidence.filter((x: unknown): x is string => typeof x === 'string').slice(0, 10)
        : [],
      deadline: str(req.body?.deadline, 40) || undefined,
      status: 'pending',
      createdAt: ts,
    };

    store.getState().approvals.unshift(approval);
    store.addNotification({
      source: 'approval',
      severity: riskLevel === 'critical' || riskLevel === 'high' ? 'critical' : 'warning',
      title: `Approval requested: ${approval.title}`,
      body: `${approval.type} on ${approval.resource} (${approval.riskLevel} risk)`,
      projectId: approval.projectId,
      entityType: 'approval',
      entityId: approval.id,
      mentionedUserIds: [],
    });
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'approval:request',
      resourceType: 'approval',
      resourceId: approval.id,
      outcome: 'success',
      details: `Requested ${approval.type} approval for "${approval.resource}" (${approval.riskLevel})`,
    });
    res.status(201).json({ approval });
  });

  router.post('/approvals/:id/decide', requirePerm('approvals:decide', 'approval'), (req: AuthedRequest, res) => {
    const id = paramStr(req.params.id);
    const approval = store.getState().approvals.find((a) => a.id === id);
    if (!approval) {
      res.status(404).json({ error: 'Approval request not found' });
      return;
    }
    if (!canAccessProjectId(req.autcirUser!, approval.projectId)) {
      denyProjectAccess(req.autcirUser!, res, 'approval', approval.id, approval.projectId);
      return;
    }
    // Independence of review: the requester cannot decide their own request while another eligible approver exists.
    if (selfApprovalBlocked(approval.requesterUserId, req.autcirUser!.id, store.getState().users, (u) => canAccessProjectId(u, approval.projectId))) {
      store.appendAudit({
        actorUserId: req.autcirUser!.id,
        actorEmail: req.autcirUser!.email,
        actorRole: req.autcirUser!.role,
        action: 'approval:self_approval_denied',
        resourceType: 'approval',
        resourceId: approval.id,
        outcome: 'denied',
        details: `Blocked self-approval of "${approval.title}": the requester cannot decide their own request while another approver exists`,
      });
      res.status(403).json({ error: 'Self-approval is blocked: the requester cannot decide their own approval while another approver exists' });
      return;
    }
    if (approval.status !== 'pending') {
      res.status(409).json({ error: `Approval already finalized (${approval.status})` });
      return;
    }
    const decision = req.body?.decision === 'approved' ? 'approved' : req.body?.decision === 'rejected' ? 'rejected' : null;
    if (!decision) {
      res.status(400).json({ error: 'Decision must be "approved" or "rejected"' });
      return;
    }

    const user = req.autcirUser!;
    const ts = nowIso();
    approval.status = decision;
    approval.decidedByUserId = user.id;
    approval.decidedByName = user.name;
    approval.decisionNote = str(req.body?.note, 1000) || undefined;
    approval.decidedAt = ts;

    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: `approval:${decision}`,
      resourceType: 'approval',
      resourceId: approval.id,
      outcome: 'success',
      details: `${decision.toUpperCase()} "${approval.title}" (${approval.resource})${approval.decisionNote ? ` — ${approval.decisionNote}` : ''}`,
    });

    res.json({ approval });
  });

  // ---------------------------------------------------------------------------
  // Incidents (with Project Scope Enforcement)
  // ---------------------------------------------------------------------------

  router.get('/incidents', requirePerm('read', 'incident'), (req: AuthedRequest, res) => {
    const user = req.autcirUser!;
    res.json({ incidents: store.getState().incidents.filter((i) => canAccessProjectId(user, i.projectId)) });
  });

  router.get('/incidents/:id', requirePerm('read', 'incident'), (req: AuthedRequest, res) => {
    const id = paramStr(req.params.id);
    const incident = store.getState().incidents.find((i) => i.id === id);
    if (!incident) {
      res.status(404).json({ error: 'Incident not found' });
      return;
    }
    if (!canAccessProjectId(req.autcirUser!, incident.projectId)) {
      denyProjectAccess(req.autcirUser!, res, 'incident', incident.id, incident.projectId);
      return;
    }
    res.json({ incident });
  });

  router.post('/incidents', requirePerm('incidents:write', 'incident'), (req: AuthedRequest, res) => {
    const user = req.autcirUser!;
    const title = str(req.body?.title, 200);
    const projectId = str(req.body?.projectId, 64) || undefined;
    if (title.length < 3) {
      res.status(400).json({ error: 'Incident title must be at least 3 characters' });
      return;
    }
    if (projectId && !canAccessProjectId(user, projectId)) {
      denyProjectAccess(user, res, 'incident', 'new', projectId);
      return;
    }
    const severity: IncidentSeverity = VALID_INCIDENT_SEV.includes(req.body?.severity) ? req.body.severity : 'sev2';
    const ts = nowIso();
    const incident: Incident = {
      id: `inc-${randomUUID().slice(0, 8)}`,
      title,
      severity,
      status: 'open',
      projectId,
      repositoryId: str(req.body?.repositoryId, 64) || undefined,
      commanderUserId: user.id,
      summary: str(req.body?.summary, 2000),
      impact: str(req.body?.impact, 1000),
      timeline: [{ id: `itl-${randomUUID().slice(0, 6)}`, timestamp: ts, actor: user.name, note: `Declared ${severity.toUpperCase()} incident` }],
      createdAt: ts,
      updatedAt: ts,
    };
    store.getState().incidents.unshift(incident);
    store.addNotification({
      source: 'incident',
      severity: severity === 'sev1' || severity === 'sev2' ? 'critical' : 'warning',
      title: `[${severity.toUpperCase()}] ${incident.title}`,
      body: incident.impact || incident.summary || 'Incident opened',
      projectId: incident.projectId,
      entityType: 'incident',
      entityId: incident.id,
      mentionedUserIds: [],
    });
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'incident:declare',
      resourceType: 'incident',
      resourceId: incident.id,
      outcome: 'success',
      details: `Declared ${severity.toUpperCase()} incident: ${incident.title}`,
    });
    res.status(201).json({ incident });
  });

  router.patch('/incidents/:id', requirePerm('incidents:write', 'incident'), (req: AuthedRequest, res) => {
    const id = paramStr(req.params.id);
    const incident = store.getState().incidents.find((i) => i.id === id);
    if (!incident) {
      res.status(404).json({ error: 'Incident not found' });
      return;
    }
    if (!canAccessProjectId(req.autcirUser!, incident.projectId)) {
      denyProjectAccess(req.autcirUser!, res, 'incident', incident.id, incident.projectId);
      return;
    }
    const ts = nowIso();
    if (VALID_INCIDENT_STATUS.includes(req.body?.status) && req.body.status !== incident.status) {
      incident.timeline.unshift({
        id: `itl-${randomUUID().slice(0, 6)}`,
        timestamp: ts,
        actor: req.autcirUser!.name,
        note: `Status changed ${incident.status} -> ${req.body.status}`,
      });
      incident.status = req.body.status;
      if (incident.status === 'resolved') incident.resolvedAt = ts;
    }
    if (typeof req.body?.timelineNote === 'string' && req.body.timelineNote.trim()) {
      incident.timeline.unshift({
        id: `itl-${randomUUID().slice(0, 6)}`,
        timestamp: ts,
        actor: req.autcirUser!.name,
        note: str(req.body.timelineNote, 1000),
      });
    }
    incident.updatedAt = ts;
    store.appendAudit({
      actorUserId: req.autcirUser!.id,
      actorEmail: req.autcirUser!.email,
      actorRole: req.autcirUser!.role,
      action: 'incident:update',
      resourceType: 'incident',
      resourceId: incident.id,
      outcome: 'success',
      details: `Updated incident ${incident.id} (status=${incident.status})`,
    });
    res.json({ incident });
  });

  // ---------------------------------------------------------------------------
  // Notifications / Team Inbox (Scoped to Accessible Projects)
  // ---------------------------------------------------------------------------

  router.get('/notifications', requirePerm('read', 'notification'), (req: AuthedRequest, res) => {
    const user = req.autcirUser!;
    res.json({ notifications: store.getState().notifications.filter((n) => canAccessProjectId(user, n.projectId)) });
  });

  router.patch('/notifications/:id', requirePerm('read', 'notification'), (req: AuthedRequest, res) => {
    const id = paramStr(req.params.id);
    const item = store.getState().notifications.find((n) => n.id === id);
    if (!item) {
      res.status(404).json({ error: 'Notification not found' });
      return;
    }
    if (!canAccessProjectId(req.autcirUser!, item.projectId)) {
      denyProjectAccess(req.autcirUser!, res, 'notification', item.id, item.projectId);
      return;
    }
    if (typeof req.body?.read === 'boolean') item.read = req.body.read;
    if (typeof req.body?.archived === 'boolean') item.archived = req.body.archived;
    store.save();
    res.json({ notification: item });
  });

  router.post('/notifications/mark-all-read', requirePerm('read', 'notification'), (req: AuthedRequest, res) => {
    const user = req.autcirUser!;
    for (const n of store.getState().notifications) {
      if (canAccessProjectId(user, n.projectId)) n.read = true;
    }
    store.save();
    res.json({ ok: true });
  });

  // ---------------------------------------------------------------------------
  // Documents & Engineering Knowledge (Markdown / ADR / Runbooks)
  // ---------------------------------------------------------------------------

  router.get('/documents', requirePerm('read', 'document'), (req: AuthedRequest, res) => {
    const user = req.autcirUser!;
    res.json({ documents: store.getState().documents.filter((d) => canAccessProjectId(user, d.projectId)) });
  });

  router.get('/documents/:id', requirePerm('read', 'document'), (req: AuthedRequest, res) => {
    const id = paramStr(req.params.id);
    const doc = store.getState().documents.find((d) => d.id === id);
    if (!doc) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }
    if (!canAccessProjectId(req.autcirUser!, doc.projectId)) {
      denyProjectAccess(req.autcirUser!, res, 'document', doc.id, doc.projectId);
      return;
    }
    res.json({ document: doc });
  });

  router.post('/documents', requirePerm('docs:write', 'document'), (req: AuthedRequest, res) => {
    const user = req.autcirUser!;
    const title = str(req.body?.title, 200);
    const projectId = str(req.body?.projectId, 64) || undefined;
    if (title.length < 2) {
      res.status(400).json({ error: 'Document title must be at least 2 characters' });
      return;
    }
    if (projectId && !canAccessProjectId(user, projectId)) {
      denyProjectAccess(user, res, 'document', 'new', projectId);
      return;
    }
    const category: DocumentCategory = VALID_DOC_CATS.includes(req.body?.category) ? req.body.category : 'adr';
    const sourceOfTruth: DocumentSourceOfTruth = VALID_DOC_SOURCES.includes(req.body?.sourceOfTruth)
      ? req.body.sourceOfTruth
      : 'local';
    const ts = nowIso();
    const doc: KnowledgeDocument = {
      id: `doc-${randomUUID().slice(0, 8)}`,
      title,
      category,
      sourceOfTruth,
      sourceUrl: sanitizeHttpUrl(str(req.body?.sourceUrl, 300)),
      projectId,
      repositoryId: str(req.body?.repositoryId, 64) || undefined,
      linkedTaskIds: Array.isArray(req.body?.linkedTaskIds)
        ? req.body.linkedTaskIds.filter((x: unknown): x is string => typeof x === 'string').slice(0, 20)
        : [],
      contentMarkdown: str(req.body?.contentMarkdown, 40_000),
      authorName: user.name,
      updatedByName: user.name,
      createdAt: ts,
      updatedAt: ts,
    };
    store.getState().documents.unshift(doc);
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'document:create',
      resourceType: 'document',
      resourceId: doc.id,
      outcome: 'success',
      details: `Created ${doc.category} document "${doc.title}" (source=${doc.sourceOfTruth})`,
    });
    res.status(201).json({ document: doc });
  });

  router.patch('/documents/:id', requirePerm('docs:write', 'document'), (req: AuthedRequest, res) => {
    const id = paramStr(req.params.id);
    const doc = store.getState().documents.find((d) => d.id === id);
    if (!doc) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }
    if (!canAccessProjectId(req.autcirUser!, doc.projectId)) {
      denyProjectAccess(req.autcirUser!, res, 'document', doc.id, doc.projectId);
      return;
    }
    if (typeof req.body?.title === 'string' && req.body.title.trim().length >= 2) doc.title = str(req.body.title, 200);
    if (VALID_DOC_CATS.includes(req.body?.category)) doc.category = req.body.category;
    if (VALID_DOC_SOURCES.includes(req.body?.sourceOfTruth)) doc.sourceOfTruth = req.body.sourceOfTruth;
    if ('sourceUrl' in (req.body ?? {})) doc.sourceUrl = sanitizeHttpUrl(str(req.body.sourceUrl, 300));
    if (typeof req.body?.contentMarkdown === 'string') doc.contentMarkdown = str(req.body.contentMarkdown, 40_000);
    doc.updatedByName = req.autcirUser!.name;
    doc.updatedAt = nowIso();
    store.appendAudit({
      actorUserId: req.autcirUser!.id,
      actorEmail: req.autcirUser!.email,
      actorRole: req.autcirUser!.role,
      action: 'document:update',
      resourceType: 'document',
      resourceId: doc.id,
      outcome: 'success',
      details: `Updated document "${doc.title}"`,
    });
    res.json({ document: doc });
  });

  router.delete('/documents/:id', requirePerm('docs:write', 'document'), (req: AuthedRequest, res) => {
    const id = paramStr(req.params.id);
    const state = store.getState();
    const idx = state.documents.findIndex((d) => d.id === id);
    if (idx === -1) {
      res.status(404).json({ error: 'Document not found' });
      return;
    }
    const doc = state.documents[idx];
    if (!canAccessProjectId(req.autcirUser!, doc.projectId)) {
      denyProjectAccess(req.autcirUser!, res, 'document', doc.id, doc.projectId);
      return;
    }
    state.documents.splice(idx, 1);
    store.appendAudit({
      actorUserId: req.autcirUser!.id,
      actorEmail: req.autcirUser!.email,
      actorRole: req.autcirUser!.role,
      action: 'document:delete',
      resourceType: 'document',
      resourceId: doc.id,
      outcome: 'success',
      details: `Deleted document "${doc.title}"`,
    });
    res.json({ ok: true });
  });

  // ---------------------------------------------------------------------------
  // Integrations (Encrypted Vault + Live Health Checks + Disconnect)
  // ---------------------------------------------------------------------------

  router.get('/integrations', requirePerm('read', 'integration'), (_req, res) => {
    res.json({ integrations: store.getPublicIntegrations() });
  });

  router.put('/integrations/:id', requirePerm('integrations:write', 'integration'), (req: AuthedRequest, res) => {
    const id = paramStr(req.params.id) as IntegrationId;
    const integration = store.getState().integrations.find((i) => i.id === id);
    if (!integration) {
      res.status(404).json({ error: 'Integration not found' });
      return;
    }
    if (integration.status === 'not_implemented') {
      res.status(501).json({ error: `${integration.name} is NOT IMPLEMENTED yet.` });
      return;
    }

    const previousEndpoint = integration.endpointUrl;
    if (typeof req.body?.endpointUrl === 'string') {
      const endpoint = req.body.endpointUrl.trim();
      if (endpoint) {
        const checked = validateExternalUrl(endpoint);
        if (!checked.ok) {
          res.status(400).json({ error: checked.error });
          return;
        }
        if (id === 'mcp' && checked.url.protocol !== 'https:') {
          res.status(400).json({ error: 'Remote MCP connections require HTTPS.' });
          return;
        }
        integration.endpointUrl = checked.url.toString().replace(/\/+$/, '');
      } else if (id !== 'github') {
        integration.endpointUrl = undefined;
      }
    }

    if (typeof req.body?.secret === 'string' && req.body.secret.trim()) {
      store.setIntegrationSecret(id, req.body.secret.trim());
    } else if (id === 'mcp' && integration.endpointUrl !== previousEndpoint) {
      store.setIntegrationSecret(id, null);
    }

    integration.status = id === 'github' || integration.endpointUrl || store.getIntegrationSecret(id)
      ? 'unverified'
      : 'unconfigured';
    integration.lastCheckedAt = undefined;
    integration.lastLatencyMs = undefined;
    integration.lastError = undefined;
    integration.discoveredTools = undefined;
    integration.rateLimitRemaining = undefined;
    store.save();

    store.appendAudit({
      actorUserId: req.autcirUser!.id,
      actorEmail: req.autcirUser!.email,
      actorRole: req.autcirUser!.role,
      action: 'integration:configure',
      resourceType: 'integration',
      resourceId: id,
      outcome: 'success',
      details: `Updated configuration for ${integration.name} (endpoint=${integration.endpointUrl ?? 'default'}, secretUpdated=${Boolean(req.body?.secret)})`,
    });

    res.json({ integration: store.toPublicIntegration(integration) });
  });

  router.post('/integrations/:id/test', requirePerm('integrations:write', 'integration'), async (req: AuthedRequest, res) => {
    const id = paramStr(req.params.id) as IntegrationId;
    const integration = store.getState().integrations.find((i) => i.id === id);
    if (!integration) {
      res.status(404).json({ error: 'Integration not found' });
      return;
    }
    if (integration.status === 'not_implemented') {
      res.status(501).json({ error: `${integration.name} is NOT IMPLEMENTED yet.` });
      return;
    }

    const secret = store.getIntegrationSecret(id);
    const ts = nowIso();
    let ok = false;
    let latencyMs = 0;
    let error: string | undefined;

    if (id === 'github') {
      const r = await checkGitHubHealth(secret);
      ok = r.ok;
      latencyMs = r.latencyMs;
      error = r.error;
      integration.rateLimitRemaining = r.rateLimitRemaining;
    } else if (id === 'eros') {
      const r = await checkErosHealth(integration.endpointUrl, secret);
      ok = r.ok;
      latencyMs = r.latencyMs;
      error = r.error;
    } else if (id === 'openhands') {
      const r = await checkOpenHandsHealth(integration.endpointUrl, secret);
      ok = r.ok;
      latencyMs = r.latencyMs;
      error = r.error;
    } else if (id === 'mcp') {
      const endpoint = integration.endpointUrl;
      const credential = integration.sealedSecret;
      const r = await probeMcpServer(endpoint, secret);
      if (integration.endpointUrl !== endpoint || integration.sealedSecret !== credential) {
        res.status(409).json({ error: 'The MCP connection changed during verification.' });
        return;
      }
      ok = r.ok;
      latencyMs = r.latencyMs;
      error = r.error;
      integration.discoveredTools = r.ok ? r.tools : undefined;
    } else {
      res.status(501).json({ error: `Connection test is unavailable for ${integration.name}.` });
      return;
    }

    const safeError = error ? redactSecrets(error) : undefined;
    integration.lastCheckedAt = ts;
    integration.lastLatencyMs = latencyMs;
    integration.lastError = ok ? undefined : safeError;
    integration.status = ok ? 'connected' : integration.endpointUrl || secret || id === 'github' ? 'error' : 'unconfigured';
    store.save();

    store.appendAudit({
      actorUserId: req.autcirUser!.id,
      actorEmail: req.autcirUser!.email,
      actorRole: req.autcirUser!.role,
      action: 'integration:healthcheck',
      resourceType: 'integration',
      resourceId: id,
      outcome: ok ? 'success' : 'error',
      details: ok ? `${integration.name} healthy (${latencyMs}ms)` : `${integration.name} check failed: ${safeError}`,
    });

    res.json({ ok, integration: store.toPublicIntegration(integration) });
  });

  router.post('/integrations/:id/disconnect', requirePerm('integrations:write', 'integration'), (req: AuthedRequest, res) => {
    const id = paramStr(req.params.id) as IntegrationId;
    const integration = store.getState().integrations.find((i) => i.id === id);
    if (!integration) {
      res.status(404).json({ error: 'Integration not found' });
      return;
    }
    store.setIntegrationSecret(id, null);
    if (id !== 'github') integration.endpointUrl = undefined;
    integration.discoveredTools = undefined;
    integration.lastError = undefined;
    integration.status = integration.status === 'not_implemented' ? 'not_implemented' : id === 'github' ? 'unverified' : 'unconfigured';
    integration.lastCheckedAt = undefined;
    integration.lastLatencyMs = undefined;
    integration.rateLimitRemaining = undefined;
    store.save();

    store.appendAudit({
      actorUserId: req.autcirUser!.id,
      actorEmail: req.autcirUser!.email,
      actorRole: req.autcirUser!.role,
      action: 'integration:disconnect',
      resourceType: 'integration',
      resourceId: id,
      outcome: 'success',
      details: `Disconnected ${integration.name} and purged vault secret`,
    });

    res.json({ integration: store.toPublicIntegration(integration) });
  });

  // ---------------------------------------------------------------------------
  // Team, RBAC Governance, Policies, Budgets & Tamper-Evident Audit Log
  // ---------------------------------------------------------------------------

  router.get('/team/members', requirePerm('read', 'team'), (_req, res) => {
    res.json({
      organization: store.getState().organization,
      teams: store.getState().teams,
      members: store.getState().users.map((u) => store.toPublicUser(u)),
    });
  });

  router.post('/team/members', requirePerm('governance:write', 'team'), (req: AuthedRequest, res) => {
    const email = str(req.body?.email, 160).toLowerCase();
    const name = str(req.body?.name, 120);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const role = req.body?.role;

    if (!email || !email.includes('@')) {
      res.status(400).json({ error: 'Valid email is required' });
      return;
    }
    if (name.length < 2) {
      res.status(400).json({ error: 'Member name must be at least 2 characters' });
      return;
    }
    if (password.length < 10) {
      res.status(400).json({ error: 'Initial password must be at least 10 characters' });
      return;
    }
    if (!isValidRole(role)) {
      res.status(400).json({ error: 'Invalid RBAC role' });
      return;
    }
    if (store.getState().users.some((u) => u.email === email)) {
      res.status(409).json({ error: 'A member with this email already exists' });
      return;
    }

    const member = store.createUser({ email, name, password, role });
    store.appendAudit({
      actorUserId: req.autcirUser!.id,
      actorEmail: req.autcirUser!.email,
      actorRole: req.autcirUser!.role,
      action: 'team:member_add',
      resourceType: 'user',
      resourceId: member.id,
      outcome: 'success',
      details: `Added ${member.email} with role "${member.role}"`,
    });
    res.status(201).json({ member: store.toPublicUser(member) });
  });

  router.patch('/team/members/:id', requirePerm('governance:write', 'team'), (req: AuthedRequest, res) => {
    const id = paramStr(req.params.id);
    const member = store.getState().users.find((u) => u.id === id);
    if (!member) {
      res.status(404).json({ error: 'Member not found' });
      return;
    }
    if (isValidRole(req.body?.role)) member.role = req.body.role;
    if (req.body?.status === 'active' || req.body?.status === 'suspended') {
      member.status = req.body.status;
      if (member.status === 'suspended') sessions.revokeAllForUser(member.id);
    }
    store.save();
    store.appendAudit({
      actorUserId: req.autcirUser!.id,
      actorEmail: req.autcirUser!.email,
      actorRole: req.autcirUser!.role,
      action: 'team:member_update',
      resourceType: 'user',
      resourceId: member.id,
      outcome: 'success',
      details: `Updated ${member.email} (role=${member.role}, status=${member.status})`,
    });
    res.json({ member: store.toPublicUser(member) });
  });

  router.get('/policies', requirePerm('read', 'policy'), (_req, res) => {
    res.json({ policies: store.getState().policies });
  });

  router.post('/policies', requirePerm('governance:write', 'policy'), (req: AuthedRequest, res) => {
    const name = str(req.body?.name, 140);
    if (name.length < 3) {
      res.status(400).json({ error: 'Policy name is required' });
      return;
    }
    const policy: GovernancePolicy = {
      id: `pol-${randomUUID().slice(0, 8)}`,
      name,
      category: str(req.body?.category, 60) || 'operations',
      enforcement:
        req.body?.enforcement === 'enforce' || req.body?.enforcement === 'audit' || req.body?.enforcement === 'disabled'
          ? req.body.enforcement
          : 'enforce',
      description: str(req.body?.description, 1000),
      requireApprovalFor: Array.isArray(req.body?.requireApprovalFor)
        ? req.body.requireApprovalFor.filter((x: unknown): x is ApprovalType => VALID_APPROVAL_TYPES.includes(x as ApprovalType))
        : [],
      updatedBy: req.autcirUser!.email,
      updatedAt: nowIso(),
    };
    store.getState().policies.unshift(policy);
    store.appendAudit({
      actorUserId: req.autcirUser!.id,
      actorEmail: req.autcirUser!.email,
      actorRole: req.autcirUser!.role,
      action: 'policy:create',
      resourceType: 'policy',
      resourceId: policy.id,
      outcome: 'success',
      details: `Created policy "${policy.name}" (${policy.enforcement})`,
    });
    res.status(201).json({ policy });
  });

  router.delete('/policies/:id', requirePerm('governance:write', 'policy'), (req: AuthedRequest, res) => {
    const id = paramStr(req.params.id);
    const state = store.getState();
    const idx = state.policies.findIndex((p) => p.id === id);
    if (idx === -1) {
      res.status(404).json({ error: 'Policy not found' });
      return;
    }
    const [removed] = state.policies.splice(idx, 1);
    store.appendAudit({
      actorUserId: req.autcirUser!.id,
      actorEmail: req.autcirUser!.email,
      actorRole: req.autcirUser!.role,
      action: 'policy:delete',
      resourceType: 'policy',
      resourceId: removed.id,
      outcome: 'success',
      details: `Deleted policy "${removed.name}"`,
    });
    res.json({ ok: true });
  });

  router.get('/budgets', requirePerm('read', 'budget'), (_req, res) => {
    res.json({ budgets: store.getState().budgets });
  });

  router.post('/budgets', requirePerm('governance:write', 'budget'), (req: AuthedRequest, res) => {
    const scopeName = str(req.body?.scopeName, 120);
    const monthlyLimitUsd = Number(req.body?.monthlyLimitUsd);
    const spentUsd = Math.max(0, Number(req.body?.spentUsd ?? 0));
    const alertThresholdPct = Math.min(100, Math.max(10, Number(req.body?.alertThresholdPct ?? 80)));

    if (scopeName.length < 2 || !Number.isFinite(monthlyLimitUsd) || monthlyLimitUsd <= 0) {
      res.status(400).json({ error: 'Valid budget scope name and positive monthly USD limit are required' });
      return;
    }
    const ratio = (spentUsd / monthlyLimitUsd) * 100;
    const budget: BudgetLimit = {
      id: `bdg-${randomUUID().slice(0, 8)}`,
      scope: req.body?.scope === 'project' || req.body?.scope === 'agent' ? req.body.scope : 'organization',
      scopeId: str(req.body?.scopeId, 64) || undefined,
      scopeName,
      monthlyLimitUsd,
      spentUsd,
      alertThresholdPct,
      status: ratio >= 100 ? 'exceeded' : ratio >= alertThresholdPct ? 'warning' : 'healthy',
      updatedAt: nowIso(),
    };
    store.getState().budgets.unshift(budget);
    store.appendAudit({
      actorUserId: req.autcirUser!.id,
      actorEmail: req.autcirUser!.email,
      actorRole: req.autcirUser!.role,
      action: 'budget:create',
      resourceType: 'budget',
      resourceId: budget.id,
      outcome: 'success',
      details: `Set ${budget.scope} budget "${budget.scopeName}" limit=$${budget.monthlyLimitUsd}/mo`,
    });
    res.status(201).json({ budget });
  });

  router.delete('/budgets/:id', requirePerm('governance:write', 'budget'), (req: AuthedRequest, res) => {
    const id = paramStr(req.params.id);
    const state = store.getState();
    const idx = state.budgets.findIndex((b) => b.id === id);
    if (idx === -1) {
      res.status(404).json({ error: 'Budget limit not found' });
      return;
    }
    const [removed] = state.budgets.splice(idx, 1);
    store.appendAudit({
      actorUserId: req.autcirUser!.id,
      actorEmail: req.autcirUser!.email,
      actorRole: req.autcirUser!.role,
      action: 'budget:delete',
      resourceType: 'budget',
      resourceId: removed.id,
      outcome: 'success',
      details: `Deleted budget limit "${removed.scopeName}"`,
    });
    res.json({ ok: true });
  });

  router.get('/audit-logs', requirePerm('audit:read', 'audit'), (_req, res) => {
    res.json({ auditLogs: store.getState().auditLogs });
  });

  router.get('/audit-logs/verify', requirePerm('audit:read', 'audit'), (_req, res) => {
    res.json(store.verifyAuditChain());
  });

  // Phase 8 — Project brain, read from the Rust control plane (the local JSON brain is not this path).
  // Without KEPLER_CONTROL_PLANE_URL and KEPLER_DESKTOP_CREDENTIAL the route answers 501: the desktop
  // keeps its local routes unchanged, but this one has no local fallback.
  router.get('/brain/project/:projectId', requirePerm('read', 'brain'), async (req: AuthedRequest, res) => {
    if (!controlPlaneConfig()) {
      res.status(501).json({ error: 'control plane not configured' });
      return;
    }
    const projectId = paramStr(req.params.projectId);
    if (!projectId) {
      res.status(400).json({ error: 'projectId is required' });
      return;
    }
    try {
      const result = await searchProjectBrain(projectId, str(req.query.q));
      res.json(result);
    } catch (error) {
      // searchProjectBrain never puts the credential or the token in a message.
      res.status(502).json({
        error: error instanceof Error ? error.message : 'control plane request failed',
      });
    }
  });

  router.get('/plan/tasks', requirePerm('read', 'agent'), async (req: AuthedRequest, res) => {
    const config = controlPlaneConfig();
    if (!config) {
      res.status(501).json({ error: 'control plane not configured' });
      return;
    }
    try {
      res.json({ tasks: await taskStatuses(config, str(req.query.ids, 800).split(',')) });
    } catch (error) {
      res.status(502).json({ error: error instanceof Error ? error.message : 'control plane request failed' });
    }
  });

  // The run's own stream, forwarded unchanged: a plan card follows what its workers did without
  // the renderer holding a control plane token.
  router.get('/runs/:runId/events', requirePerm('read', 'agent'), async (req: AuthedRequest, res) => {
    const runId = paramStr(req.params.runId);
    if (!UUID.test(runId)) {
      res.status(400).json({ error: 'invalid run id' });
      return;
    }
    if (!controlPlaneConfig()) {
      res.status(501).json({ error: 'control plane not configured' });
      return;
    }
    const since = Number(req.query.since) || 0;
    try {
      const upstream = await controlPlaneClient.openRunEvents(runId, since);
      if (!upstream.ok || !upstream.body) {
        const detail = await upstream.text().catch(() => '');
        res.status(upstream.status === 200 ? 502 : upstream.status).json({
          error: detail || `the control plane answered HTTP ${upstream.status}`,
        });
        return;
      }
      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();
      // A closed tab cancels the upstream body, so no reader outlives its page.
      res.on('close', () => {
        void upstream.body?.cancel().catch(() => undefined);
      });
      const reader = (upstream.body as unknown as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
      for (;;) {
        const { done, value } = await reader.next();
        if (done) break;
        if (value) res.write(Buffer.from(value));
      }
      res.end();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'control plane request failed';
      if (!res.headersSent) res.status(502).json({ error: message });
      else res.end();
    }
  });

  // Phase 8 — Central Brain, 12 Engineering Verticals, Structured Memory & Model Router
  const brainHelpers = {
    requirePerm,
    canAccessProject,
    canAccessProjectId,
    denyProjectAccess,
  };
  mountBrainNotes(router, {
    gateway: brainNotesGateway,
    read: requirePerm('read', 'project'),
    write: requirePerm('projects:write', 'project'),
    userOf: (req) => (req as AuthedRequest).autcirUser!,
    project: (req, res) => {
      const user = (req as AuthedRequest).autcirUser!;
      const project = store.getState().projects.find((item) => item.id === paramStr(req.params.projectId));
      if (!project) {
        res.status(404).json({ error: 'Project not found' });
        return null;
      }
      if (!canAccessProject(user, project)) {
        denyProjectAccess(user, res, 'project', project.id, project.id);
        return null;
      }
      return project;
    },
  });

  mountAgentMarket(router, {
    catalog: () => scanCatalog(catalogSources()),
    read: requirePerm('read', 'project'),
    write: requirePerm('projects:write', 'project'),
    register: (agent) => controlPlaneClient.registerAgent({ name: agent.name, slug: agent.id, system_prompt: agent.instructions }),
    saveTeam: async (cpProjectId, members, note) =>
      (await updateProjectTeamInControlPlane(cpProjectId, { members, note })) ?? { status: 501, body: { error: 'control plane not configured' } },
    project: async (req, res) => {
      const user = (req as AuthedRequest).autcirUser!;
      const project = store.getState().projects.find((item) => item.id === paramStr(req.params.projectId));
      if (!project) {
        res.status(404).json({ error: 'Project not found' });
        return null;
      }
      if (!canAccessProject(user, project)) {
        denyProjectAccess(user, res, 'project', project.id, project.id);
        return null;
      }
      const cpProjectId = await brainNotesGateway.projectId(project.name);
      if (!cpProjectId) {
        res.status(404).json({ error: 'This project is not on the control plane yet. Open its team once to create it.' });
        return null;
      }
      const team = await getProjectTeamFromControlPlane(cpProjectId);
      if (!team || team.status !== 200) {
        res.status(502).json({ error: 'could not read the project team' });
        return null;
      }
      return {
        cpProjectId,
        folders: store.getState().repositories.filter((item) => item.projectId === project.id && item.localPath).map((item) => item.localPath!),
        members: (team.body as TeamView).members,
      };
    },
  });
  router.use(createBrainRouter(store, brainHelpers));
  router.use(createRoutineRouter(store, brainHelpers));
  router.use(createWorkflowRouter(store, brainHelpers));

  // Phase 9 — Project Intelligence, Incremental Indexing, Multi-Agent Parallel DAG, Workspaces & Review
  router.use(createPhase9Router(store, brainHelpers));

  // Phase 10 — Engineering Governor, Policy Authority, Agent Skills & Capability Registry, SBOM & Benchmark
  router.use(createGovernorRouter(store, brainHelpers));

  // Phase 11 — Live Autonomous Engineering (Capabilities, Model Comparison, Mandates, Closed-Loop, Daemon)
  router.use(createAutonomousRouter(store, brainHelpers, daemon));

  // Phase 11 — Herdr Multi-CLI Execution Fabric Provider (Replaceable Adapter)
  router.use(createHerdrFabricRouter(store, brainHelpers));

  // Phase 12 — Real-Time SSE, Streaming LLM Brain, Web-Electron Parity, & Full Agent/Vertical CRUD
  router.use(
    createWebParityRouter({
      store,
      requirePerm,
      allowHostWorkspace: options.allowHostWorkspace !== false,
    }),
  );

  // Swarm — the board a run wrote, read by the panel
  router.use(createSwarmBoardRouter({ requirePerm }));

  // Phase 13 — Unified IDE Store (MCP Servers, Plugins) & Codebase Repo Study -> Central Brain
  router.use(
    createStoreCatalogRouter({
      store,
      requirePerm,
      allowHostWorkspace: options.allowHostWorkspace !== false,
    }),
  );

  router.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    if (error instanceof WorkspaceWriteConflict) {
      res.status(409).json({ error: error.message });
      return;
    }
    // A client mistake (unparsable JSON, body over the limit, unsupported media
    // type) carries a 4xx status from Express. Keep the status so callers can
    // react, but return a fixed label: the raw message can quote request data.
    const candidate = error as { status?: unknown; statusCode?: unknown } | null;
    const declared = candidate && typeof candidate.status === 'number' ? candidate.status : candidate?.statusCode;
    if (typeof declared === 'number' && declared >= 400 && declared < 500) {
      const label =
        declared === 413 ? 'Payload too large' : declared === 415 ? 'Unsupported media type' : declared === 400 ? 'Bad request' : 'Request rejected';
      res.status(declared).json({ error: label });
      return;
    }
    // Never echo a raw error (it can carry credentials from an upstream call) to the client.
    const message = error instanceof Error ? error.message : 'Unexpected error';
    console.error(`[api] ${redactSecrets(message)}`);
    res.status(500).json({ error: 'Internal server error' });
  });

  return router;
}
