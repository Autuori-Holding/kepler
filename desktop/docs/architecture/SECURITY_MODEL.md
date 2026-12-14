# AutCir DevOps Command Center — Security Model

## 1. Threat Model & Trust Boundaries

| Boundary | Threats Mitigated | Enforcement Mechanism |
| :--- | :--- | :--- |
| **Renderer <-> BFF (`/api/v1/*`)** | Unauthorized access, privilege escalation, token theft via XSS/storage | Short-lived opaque Bearer tokens stored strictly in React memory (never `localStorage`/`sessionStorage`); backend RBAC middleware on every route |
| **BFF <-> External Integrations (EROS, GitHub, OpenHands, MCP)** | SSRF to cloud metadata / internal networks, credential exfiltration, response flooding | URL scheme/host/IP guard blocking `169.254.169.254`, `metadata.google.internal`, loopback/RFC1918 (unless explicitly opted in via `AUTCIR_ALLOW_PRIVATE_URLS=true`), bounded `AbortController` timeouts, byte caps, `redirect: 'error'` on sensitive calls |
| **Secret Persistence** | Plaintext tokens on disk, secret leakage in API payloads or logs | AES-256-GCM encryption at rest with AAD bound to integration ID (`AUTCIR_ENCRYPTION_KEY` env var); API responses expose only `hasSecret: boolean` and masked hints; never logged |
| **Electron Main <-> Renderer** | RCE via Node exposure, arbitrary IPC callers, clickjacking, protocol traversal | Upstream hardening preserved: `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, `isAppFrame()` IPC guard, `app://` path confinement, Electron fuses, strict CSP |
| **Approvals & Governance** | Self-escalation, unauthorized deployment/PR approvals, tampered audit history | Backend permission check (`approvals:decide`) restricted to `owner`, `admin`, `tech_lead`, `devops`, `reviewer`; append-only `AuditEvent` emitted on every decision and denied attempt |

---

## 2. Authentication & Bootstrap Policy

1. **No Hardcoded Credentials**: No default admin passwords or seed tokens exist in source code.
2. **First-Run Claim Flow**:
   - If `AUTCIR_ADMIN_PASSCODE` is set in server environment, login uses that server-side passcode or registered accounts.
   - On a fresh workspace with zero users, the UI displays a one-time **Initialize Workspace Admin** form (`POST /api/v1/auth/claim`) creating the initial `owner` account with a strong password (`>= 10` chars) hashed via `crypto.scryptSync` + per-user random salt and verified with `crypto.timingSafeEqual`.
   - Once claimed, `/api/v1/auth/claim` permanently returns `409 Conflict`.
3. **Session Handling**:
   - Sessions use 32-byte CSPRNG tokens (`crypto.randomBytes(32).toString('hex')`) with bounded TTL (8 hours) stored server-side.
   - Client stores the Bearer token strictly in memory state; reload prompts re-authentication unless Electron main-process `safeStorage` handles refresh in desktop mode.

---

## 3. RBAC Permission Matrix (Backend-Enforced)

| Capability | Owner | Admin | Tech Lead | Developer | DevOps | Reviewer | Observer |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| Read Dashboards, Projects, Repos, Tasks, Runs, Docs | Yes | Yes | Yes | Yes | Yes | Yes | Yes |
| Create / Edit Projects & Connect Repositories | Yes | Yes | Yes | No | Yes | No | No |
| Sync Repositories (GitHub REST API) | Yes | Yes | Yes | Yes | Yes | Yes | No |
| Create / Update Engineering Tasks | Yes | Yes | Yes | Yes | Yes | No | No |
| Trigger / Retry / Stop Agent Runs | Yes | Yes | Yes | Yes | Yes | No | No |
| Request Approvals | Yes | Yes | Yes | Yes | Yes | Yes | No |
| Approve / Reject Approvals | Yes | Yes | Yes | No | Yes | Yes | No |
| Manage Incidents | Yes | Yes | Yes | Yes | Yes | No | No |
| Create / Edit Documents (ADR / Runbooks) | Yes | Yes | Yes | Yes | Yes | Yes | No |
| Manage Integrations & Secrets | Yes | Yes | No | No | Yes | No | No |
| Manage Policies, Budgets & Team Roles | Yes | Yes | No | No | No | No | No |
| View Immutable Audit Logs | Yes | Yes | Yes | No | Yes | Yes | No |

Every denied request returns `403 Forbidden` and appends a `denied` record to the immutable audit log. Approval independence is enforced in code: the account that opened an approval (`requesterUserId`) cannot decide it, and a Governor decision proposed by a person cannot be authorized by that same person, while another active account with `approvals:decide` can see the approval's project. With a single eligible approver (one person working alone) that person still decides, so a gate never becomes impossible to clear.

---

## 4. Input Validation, Safe Rendering & Dependency Posture

- **Input Validation**: All request bodies are strictly validated for types, allowed enum values, string lengths, and identifier formats (e.g., GitHub `owner/repo` regex `^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$`).
- **Safe Rendering**: React JSX escaping is used everywhere; Markdown rendering sanitizes/escapes raw HTML and restricts clickable links to `https:` and `http:` schemes (blocking `javascript:` and `data:` URIs).
- **Client identity and rate limits**: Sockets, not request headers, identify a client by default. `X-Forwarded-For` is honoured only when `AUTCIR_TRUST_PROXY=true`, and then only its rightmost hop (the address the appending proxy saw), so a client cannot reset the API rate limit or the sign-in lockout by spoofing the header.
- **Host workspace controls**: the file editor, shell and PTY are on only when the server binds a loopback address, or with `KEPLER_ALLOW_HOST_WORKSPACE=true`; `0.0.0.0` is not loopback. A PTY session belongs to the user who opened it.
