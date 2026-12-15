import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { createConnection } from 'node:net';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import type {
  HerdrCliProfile,
  HerdrControlKey,
  HerdrRoutingRecommendation,
  HerdrRuntimeStatus,
  HerdrSessionState,
  HerdrStructuredEvidence,
  HerdrTerminalLine,
  HerdrUsageTelemetry,
  OrchestrationPlan,
} from '../../shared/commandCenter';
import { redactSecrets } from '../security';

const execFileAsync = promisify(execFile);

function nowIso(): string {
  return new Date().toISOString();
}

const SAFE_ID_REGEX = /^[a-zA-Z0-9._-]{1,64}$/;
export const SAFE_MACHINE_LABEL_REGEX = /^[a-zA-Z0-9._-]{1,48}$/;
export const HERDR_PANE_ID_REGEX = /^w[A-Za-z0-9]+:p[0-9]+$/;

export const ALLOWED_CONTROL_KEYS: ReadonlySet<HerdrControlKey> = new Set([
  'enter',
  'esc',
  'ctrl+c',
  'y',
  'n',
  'tab',
  'up',
  'down',
  'space',
]);

export const NATIVE_AGENT_KINDS: Readonly<Record<string, string>> = {
  pi: 'pi',
  devin: 'devin',
  agy: 'agy',
  cline: 'cline',
  omp: 'omp',
  mastracode: 'mastracode',
  kiro: 'kiro',
  qodercli: 'qodercli',
  letta: 'letta',
  maki: 'maki',
  muse: 'muse',
  copilot: 'copilot',
  claude: 'claude',
  codex: 'codex',
  opencode: 'opencode',
  gemini: 'gemini',
  'cursor-agent': 'cursor',
  amp: 'amp',
  kimi: 'kimi',
  qwen: 'qwen',
  hermes: 'hermes',
  grok: 'grok',
  droid: 'droid',
  kilocode: 'kilo',
};

export interface HerdrCommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  notInstalled?: boolean;
}

export type HerdrCliExecutor = (
  binary: string,
  args: string[],
  timeoutMs: number,
) => Promise<HerdrCommandResult>;

let customExecutorForTesting: HerdrCliExecutor | null = null;

/**
 * Allows deterministic unit tests to stub `herdr` / CLI executions without spawning real processes.
 */
export function setHerdrExecutorForTesting(executor: HerdrCliExecutor | null): void {
  customExecutorForTesting = executor;
}

/**
 * Per-pane serialized async command queue.
 * Different panes execute in parallel without blocking Node's event loop,
 * while commands targeting the same pane execute strictly in order.
 */
class HerdrCommandQueue {
  private readonly chains = new Map<string, Promise<unknown>>();

  enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(key) ?? Promise.resolve();
    const next = prev.then(task, task);
    const cleanup = next.finally(() => {
      if (this.chains.get(key) === cleanup) {
        this.chains.delete(key);
      }
    });
    this.chains.set(key, cleanup);
    return next;
  }
}

const paneCommandQueue = new HerdrCommandQueue();

function decodeHerdrResult<T>(output: string): T | undefined {
  try {
    return (JSON.parse(output) as { result?: T }).result;
  } catch {
    return undefined;
  }
}

export function sanitizeMachineLabel(label?: string): string | undefined {
  if (!label) return undefined;
  const trimmed = label.trim();
  if (!trimmed || trimmed === 'local') return undefined;
  if (!SAFE_MACHINE_LABEL_REGEX.test(trimmed)) return undefined;
  return trimmed;
}

function withMachineArgs(args: string[], machineLabel?: string): string[] {
  const safe = sanitizeMachineLabel(machineLabel);
  return safe ? ['--machine', safe, ...args] : args;
}

/**
 * Canonical catalog of CLI coding agents supported by Herdr (github.com/herdrdev/herdr).
 */
const HERDR_CLI_DEFINITIONS: Array<Omit<HerdrCliProfile, 'binaryInstalledLocally' | 'localVersion'>> = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    binary: 'claude',
    supportTier: 'full_session_resume',
    supportsSessionResume: true,
    recommendedVerticalIds: ['v02-backend', 'v01-architecture', 'v06-database'],
    defaultCapabilities: ['full_session_resume', 'multi_file_edit', 'mcp_tools', 'diff_verification'],
    notes: 'Full Herdr integration with session ID tracking, --mcp-config injection, and post-restart resume.',
    models: ['sonnet', 'opus', 'haiku'],
    modelFlag: { flag: '--model', style: 'space' },
  },
  {
    id: 'codex-cli',
    name: 'Codex CLI',
    binary: 'codex',
    supportTier: 'full_session_resume',
    supportsSessionResume: true,
    recommendedVerticalIds: ['v03-frontend', 'v07-qa', 'v02-backend'],
    defaultCapabilities: ['full_session_resume', 'sandbox_exec', 'mcp_tools', 'patch_generation'],
    notes: 'Full Herdr integration with session resume, sandboxed execution, and MCP server injection.',
    models: ['gpt-5-codex', 'gpt-5', 'o3'],
    modelFlag: { flag: '-m', style: 'space' },
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    binary: 'opencode',
    supportTier: 'full_session_resume',
    supportsSessionResume: true,
    recommendedVerticalIds: ['v04-security', 'v09-code-review', 'v02-backend'],
    defaultCapabilities: ['full_session_resume', 'multi_provider_llm', 'mcp_tools', 'security_review'],
    notes: 'Full Herdr integration; strong fit for independent security & code review panes.',
    models: [],
    modelFlag: { flag: '-m', style: 'space' },
    modelsOpen: true,
  },
  {
    id: 'gemini-cli',
    name: 'Gemini CLI',
    binary: 'gemini',
    supportTier: 'full_session_resume',
    supportsSessionResume: true,
    recommendedVerticalIds: ['v01-architecture', 'v11-documentation', 'v08-ai-agents'],
    defaultCapabilities: ['full_session_resume', 'long_context_analysis', 'mcp_tools'],
    notes: 'Full Herdr integration with large-context architecture and documentation workflows.',
    models: ['gemini-3-pro', 'gemini-3-flash'],
    modelFlag: { flag: '-m', style: 'space' },
  },
  {
    id: 'cursor-agent',
    name: 'Cursor Agent CLI',
    binary: 'cursor-agent',
    supportTier: 'full_session_resume',
    supportsSessionResume: true,
    recommendedVerticalIds: ['v03-frontend', 'v10-product-ux'],
    defaultCapabilities: ['full_session_resume', 'ui_refactoring'],
    notes: 'Full Herdr integration with session tracking.',
    models: [],
    modelFlag: { flag: '--model', style: 'space' },
    modelsOpen: true,
  },
  {
    id: 'amp',
    name: 'Amp CLI',
    binary: 'amp',
    supportTier: 'full_session_resume',
    supportsSessionResume: true,
    recommendedVerticalIds: ['v02-backend', 'v07-qa'],
    defaultCapabilities: ['full_session_resume', 'code_synthesis'],
    notes: 'Full Herdr integration with thread/session resume.',
    models: [],
    modelFlag: { flag: '-m', style: 'space' },
  },
  {
    id: 'github-copilot-cli',
    name: 'GitHub Copilot CLI',
    binary: 'copilot',
    supportTier: 'terminal_state_only',
    supportsSessionResume: false,
    recommendedVerticalIds: ['v05-devops', 'v12-release'],
    defaultCapabilities: ['terminal_state_detection', 'gh_workflow_assist'],
    notes: 'Tracked via terminal state detection only (no native Herdr session resume).',
    models: [],
  },
  {
    id: 'kimi-code-cli',
    name: 'Kimi Code CLI',
    binary: 'kimi',
    supportTier: 'terminal_state_only',
    supportsSessionResume: false,
    recommendedVerticalIds: ['v02-backend', 'v08-ai-agents'],
    defaultCapabilities: ['terminal_state_detection'],
    notes: 'Detected via Herdr terminal activity state; session resume not supported.',
    models: [],
    modelFlag: { flag: '-m', style: 'space' },
  },
  {
    id: 'qwen-code',
    name: 'Qwen Code',
    binary: 'qwen',
    supportTier: 'terminal_state_only',
    supportsSessionResume: false,
    recommendedVerticalIds: ['v02-backend', 'v07-qa'],
    defaultCapabilities: ['terminal_state_detection'],
    notes: 'Detected via Herdr terminal state only.',
    models: [],
    modelFlag: { flag: '-m', style: 'space' },
  },
  {
    id: 'hermes-agent',
    name: 'Hermes Agent',
    binary: 'hermes',
    supportTier: 'terminal_state_only',
    supportsSessionResume: false,
    recommendedVerticalIds: ['v08-ai-agents', 'v05-devops'],
    defaultCapabilities: ['terminal_state_detection'],
    notes: 'Detected via Herdr terminal state only.',
    models: [],
  },
  {
    id: 'grok-cli',
    name: 'Grok CLI',
    binary: 'grok',
    supportTier: 'terminal_state_only',
    supportsSessionResume: false,
    recommendedVerticalIds: ['v01-architecture'],
    defaultCapabilities: ['terminal_state_detection'],
    notes: 'Detected via Herdr terminal state only.',
    models: [],
    modelFlag: { flag: '-m', style: 'space' },
  },
  {
    id: 'droid',
    name: 'Droid CLI',
    binary: 'droid',
    supportTier: 'terminal_state_only',
    supportsSessionResume: false,
    recommendedVerticalIds: ['v05-devops', 'v02-backend'],
    defaultCapabilities: ['terminal_state_detection'],
    notes: 'Detected via Herdr terminal state only.',
    models: [],
  },
  {
    id: 'kilo-code-cli',
    name: 'Kilo Code CLI',
    binary: 'kilocode',
    supportTier: 'terminal_state_only',
    supportsSessionResume: false,
    recommendedVerticalIds: ['v03-frontend', 'v09-code-review'],
    defaultCapabilities: ['terminal_state_detection'],
    notes: 'Detected via Herdr terminal state only.',
    models: [],
  },
  {
    id: 'pi',
    name: 'Pi',
    binary: 'pi',
    supportTier: 'terminal_state_only',
    supportsSessionResume: false,
    recommendedVerticalIds: ['v02-backend'],
    defaultCapabilities: ['terminal_state_detection'],
    notes: 'Detected via Herdr terminal state only.',
    modelFlag: { flag: '-m', style: 'space' },
  },
  {
    id: 'devin',
    name: 'Devin',
    binary: 'devin',
    supportTier: 'terminal_state_only',
    supportsSessionResume: false,
    recommendedVerticalIds: ['v03-frontend'],
    defaultCapabilities: ['terminal_state_detection'],
    notes: 'Detected via Herdr terminal state only.',
  },
  {
    id: 'agy',
    name: 'Antigravity CLI',
    binary: 'agy',
    supportTier: 'terminal_state_only',
    supportsSessionResume: false,
    recommendedVerticalIds: ['v01-architecture', 'v08-ai-agents'],
    defaultCapabilities: ['terminal_state_detection'],
    notes: 'Google Antigravity CLI, detected via Herdr terminal state.',
    modelFlag: { flag: '--model', style: 'space' },
  },
  {
    id: 'cline',
    name: 'Cline',
    binary: 'cline',
    supportTier: 'terminal_state_only',
    supportsSessionResume: false,
    recommendedVerticalIds: ['v02-backend'],
    defaultCapabilities: ['terminal_state_detection'],
    notes: 'Detected via Herdr terminal state only.',
  },
  {
    id: 'omp',
    name: 'Oh My Posh Agent',
    binary: 'omp',
    supportTier: 'terminal_state_only',
    supportsSessionResume: false,
    recommendedVerticalIds: ['v05-devops'],
    defaultCapabilities: ['terminal_state_detection'],
    notes: 'Detected via Herdr terminal state only.',
  },
  {
    id: 'mastracode',
    name: 'Mastra Code',
    binary: 'mastracode',
    supportTier: 'terminal_state_only',
    supportsSessionResume: false,
    recommendedVerticalIds: ['v02-backend'],
    defaultCapabilities: ['terminal_state_detection'],
    notes: 'Detected via Herdr terminal state only.',
  },
  {
    id: 'kiro',
    name: 'Kiro',
    binary: 'kiro',
    supportTier: 'terminal_state_only',
    supportsSessionResume: false,
    recommendedVerticalIds: ['v01-architecture'],
    defaultCapabilities: ['terminal_state_detection'],
    notes: 'Detected via Herdr terminal state only.',
  },
  {
    id: 'qodercli',
    name: 'Qoder CLI',
    binary: 'qodercli',
    supportTier: 'terminal_state_only',
    supportsSessionResume: false,
    recommendedVerticalIds: ['v03-frontend'],
    defaultCapabilities: ['terminal_state_detection'],
    notes: 'Detected via Herdr terminal state only.',
  },
  {
    id: 'letta',
    name: 'Letta',
    binary: 'letta',
    supportTier: 'terminal_state_only',
    supportsSessionResume: false,
    recommendedVerticalIds: ['v08-ai-agents'],
    defaultCapabilities: ['terminal_state_detection'],
    notes: 'Detected via Herdr terminal state only.',
  },
  {
    id: 'maki',
    name: 'Maki',
    binary: 'maki',
    supportTier: 'terminal_state_only',
    supportsSessionResume: false,
    recommendedVerticalIds: ['v07-qa'],
    defaultCapabilities: ['terminal_state_detection'],
    notes: 'Detected via Herdr terminal state only.',
  },
  {
    id: 'muse',
    name: 'Muse',
    binary: 'muse',
    supportTier: 'terminal_state_only',
    supportsSessionResume: false,
    recommendedVerticalIds: ['v10-product-ux'],
    defaultCapabilities: ['terminal_state_detection'],
    notes: 'Detected via Herdr terminal state only.',
  },
];

const ALLOWED_CLI_BINARIES = new Set(HERDR_CLI_DEFINITIONS.map((d) => d.binary));

async function defaultExecuteBinary(
  binary: string,
  args: string[],
  timeoutMs: number,
): Promise<HerdrCommandResult> {
  if (customExecutorForTesting) {
    return customExecutorForTesting(binary, args, timeoutMs);
  }
  try {
    const { stdout, stderr } = await execFileAsync(binary, args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
    });
    return { ok: true, stdout: redactSecrets(stdout), stderr: redactSecrets(stderr) };
  } catch (err: unknown) {
    const e = err as NodeJS.ErrnoException & { stdout?: string | Buffer; stderr?: string | Buffer };
    if (e.code === 'ENOENT') {
      return {
        ok: false,
        stdout: '',
        stderr: `${binary} binary is not installed in PATH on this host.`,
        notInstalled: true,
      };
    }
    const stdout =
      typeof e.stdout === 'string' ? e.stdout : Buffer.isBuffer(e.stdout) ? e.stdout.toString('utf8') : '';
    const stderr =
      typeof e.stderr === 'string'
        ? e.stderr
        : Buffer.isBuffer(e.stderr)
          ? e.stderr.toString('utf8')
          : e.message || `${binary} command failed`;
    return { ok: false, stdout: redactSecrets(stdout), stderr: redactSecrets(stderr) };
  }
}

async function probeHardcodedBinaryAsync(binary: string): Promise<{ installed: boolean; version?: string }> {
  if (binary !== 'herdr' && !ALLOWED_CLI_BINARIES.has(binary)) {
    return { installed: false };
  }
  const res = await defaultExecuteBinary(binary, ['--version'], 2000);
  if (!res.ok) return { installed: false };
  const firstLine = res.stdout.trim().split(/\r?\n/)[0]?.slice(0, 100) || 'installed';
  return { installed: true, version: redactSecrets(firstLine) };
}

export function getHerdrCliDefinition(id: string) {
  return HERDR_CLI_DEFINITIONS.find((entry) => entry.id === id);
}

export function herdrAcceptsModel(profileId: string, model?: string | null): boolean {
  const profile = getHerdrCliDefinition(profileId);
  if (!profile?.modelFlag || !model) return false;
  const value = model.trim();
  // A value that is not a plain model id never becomes an argument, so it is never accepted either.
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/#-]{0,120}$/.test(value)) return false;
  const listed = profile.models ?? [];
  if (listed.length > 0) return listed.includes(value);
  // A CLI with neither a list nor open validation keeps its own picker: we never guess a flag value.
  return Boolean(profile.modelsOpen);
}

/**
 * The CLI arguments that pick a model for a CLI, from the profile's own syntax.
 * Returns [] when the CLI takes no model flag, when no model was asked for, or when the string is not
 * a plain model id (so nothing user-supplied becomes a shell-ish argument).
 */
export function herdrModelArgs(profileId: string, model?: string | null): string[] {
  const profile = getHerdrCliDefinition(profileId);
  if (!profile?.modelFlag || !model) return [];
  if (!herdrAcceptsModel(profileId, model)) return [];
  const value = model.trim();
  const { flag, style } = profile.modelFlag;
  return style === 'equals' ? [`${flag}=${value}`] : [flag, value];
}

/** The models a Herdr CLI offers, the first being its default. */
export function herdrCliModels(profileId: string): string[] {
  return getHerdrCliDefinition(profileId)?.models ?? [];
}

export function getHerdrCliCatalog(): HerdrCliProfile[] {
  return HERDR_CLI_DEFINITIONS.map((def) => ({
    ...def,
    binaryInstalledLocally: false,
  }));
}

export async function getHerdrCliCatalogAsync(): Promise<HerdrCliProfile[]> {
  return Promise.all(
    HERDR_CLI_DEFINITIONS.map(async (definition) => {
      const probe = await probeHardcodedBinaryAsync(definition.binary);
      return {
        ...definition,
        binaryInstalledLocally: probe.installed,
        localVersion: probe.version,
      };
    }),
  );
}

export function resolveHerdrSocketPath(): string | undefined {
  const configured = process.env.HERDR_SOCKET_PATH?.trim();
  if (configured) {
    if (/[\0\r\n;|&$`]/.test(configured)) return undefined;
    return resolve(configured);
  }
  const xdg = process.env.XDG_RUNTIME_DIR?.trim();
  const candidates = [
    ...(xdg ? [resolve(xdg, 'herdr.sock'), resolve(xdg, 'herdr', 'herdr.sock')] : []),
    '/tmp/herdr.sock',
  ];
  return candidates.find((p) => existsSync(p));
}

async function probeUnixSocket(socketPath: string): Promise<boolean> {
  try {
    if (!existsSync(socketPath)) return false;
    const st = statSync(socketPath);
    if (!st.isSocket()) return false;
  } catch {
    return false;
  }

  return await new Promise<boolean>((resolvePromise) => {
    const conn = createConnection({ path: socketPath });
    const timer = setTimeout(() => {
      conn.destroy();
      resolvePromise(false);
    }, 1500);
    conn.once('connect', () => {
      clearTimeout(timer);
      conn.end();
      resolvePromise(true);
    });
    conn.once('error', () => {
      clearTimeout(timer);
      resolvePromise(false);
    });
  });
}

/**
 * Invokes Herdr CLI asynchronously (argv-only, no shell, non-blocking).
 * Propagates `--machine <label>` safely when targeting a remote SSH runner.
 */
export async function runHerdrCliCommandAsync(
  args: string[],
  timeoutMs = 8000,
  machineLabel?: string,
  queueKey?: string,
): Promise<HerdrCommandResult> {
  const finalArgs = withMachineArgs(args, machineLabel);
  const run = () => defaultExecuteBinary('herdr', finalArgs, timeoutMs);
  return queueKey ? paneCommandQueue.enqueue(queueKey, run) : run();
}

export async function probeHerdrRuntime(
  discoveredCatalog?: HerdrCliProfile[],
  machinesCount = 0,
): Promise<HerdrRuntimeStatus> {
  const checkedAt = nowIso();
  const [cliProbe, catalog] = await Promise.all([
    probeHardcodedBinaryAsync('herdr'),
    discoveredCatalog ? Promise.resolve(discoveredCatalog) : getHerdrCliCatalogAsync(),
  ]);
  let socketPath = resolveHerdrSocketPath();
  let activePanesDiscovered = 0;

  if (cliProbe.installed) {
    const [status, panes] = await Promise.all([
      runHerdrCliCommandAsync(['status', 'server', '--json'], 3000),
      runHerdrCliCommandAsync(['pane', 'list'], 3000),
    ]);
    if (status.ok) {
      try {
        const reported: unknown = (JSON.parse(status.stdout) as { socket?: unknown }).socket;
        if (typeof reported === 'string') socketPath = reported;
      } catch {
        // Older versions may return plain text.
      }
    }
    if (panes.ok) {
      const result = decodeHerdrResult<{ panes?: unknown[] }>(panes.stdout);
      if (Array.isArray(result?.panes)) activePanesDiscovered = result.panes.length;
    }
  }

  const socketReachable = socketPath ? await probeUnixSocket(socketPath) : false;
  const installedCliCount = catalog.filter((c) => c.binaryInstalledLocally).length;

  const transportMode: HerdrRuntimeStatus['transportMode'] = socketReachable
    ? 'socket_api'
    : cliProbe.installed
      ? 'cli_binary'
      : 'not_installed';

  const persistenceSemantics =
    'Herdr daemon keeps CLI agents alive across UI disconnects and restarts (resets on host reboot); use Reconcile to re-attach live panes or configure remote SSH runners.';

  const detail =
    transportMode === 'socket_api'
      ? `Herdr Unix socket reachable at ${socketPath} (${activePanesDiscovered} active pane(s); ${installedCliCount}/${catalog.length} CLI binaries detected).`
      : transportMode === 'cli_binary'
        ? `Herdr CLI detected (${cliProbe.version}); ${activePanesDiscovered} active pane(s), ${installedCliCount}/${catalog.length} CLI binaries installed locally.`
        : `Herdr CLI/socket is not installed on this host (${installedCliCount}/${catalog.length} coding CLI binaries detected). Install Herdr locally or add a remote SSH machine runner.`;

  return {
    provider: 'herdr',
    installed: cliProbe.installed || socketReachable,
    version: cliProbe.version,
    socketPath,
    socketReachable,
    transportMode,
    persistenceSemantics,
    activePanesDiscovered,
    installedCliCount,
    totalCatalogClis: catalog.length,
    machinesCount,
    checkedAt,
    detail,
    remediationHint:
      transportMode === 'not_installed'
        ? 'Install Herdr from https://github.com/herdrdev/herdr on the workstation/runner host (or export HERDR_SOCKET_PATH) and install desired coding CLIs (claude, codex, opencode, gemini).'
        : undefined,
  };
}

export interface MissionMcp {
  endpoint: string;
  tools: string[];
  bearerTokenEnv?: string;
}

export interface MultiCliMcpConfig {
  legacyMissionMcp?: MissionMcp;
  mcpConfigFilePath?: string;
  httpServers?: Array<{
    slug: string;
    endpointUrl: string;
    tools: string[];
    bearerTokenEnv?: string;
  }>;
}

export async function spawnHerdrPane(input: {
  paneId: string;
  cliBinary: string;
  workingDirectory: string;
  initialPrompt?: string;
  mcp?: MissionMcp;
  multiCliMcp?: MultiCliMcpConfig;
  machineLabel?: string;
  /** Extra CLI arguments for the agent itself (model, permission mode), appended after `--`. */
  cliArgs?: string[];
}): Promise<{
  ok: boolean;
  executionMode: 'live_herdr_cli' | 'herdr_not_installed';
  output: string;
  state: HerdrSessionState;
  nativePaneId?: string;
}> {
  const agentKind = NATIVE_AGENT_KINDS[input.cliBinary];
  const failed = (output: string) => ({
    ok: false,
    executionMode: 'live_herdr_cli' as const,
    output,
    state: 'failed' as const,
  });
  if (!SAFE_ID_REGEX.test(input.paneId) || !ALLOWED_CLI_BINARIES.has(input.cliBinary) || !agentKind) {
    return failed('This CLI has no verified Herdr agent-start mapping.');
  }
  const machineLabel = sanitizeMachineLabel(input.machineLabel);
  const cwd = machineLabel ? input.workingDirectory.trim() : resolve(input.workingDirectory);
  if (!machineLabel && !existsSync(cwd)) {
    return failed('Working directory does not exist.');
  }

  const created = await runHerdrCliCommandAsync(
    ['workspace', 'create', '--label', input.paneId, '--cwd', cwd, '--no-focus'],
    10_000,
    machineLabel,
  );
  if (created.notInstalled) {
    return {
      ok: false,
      executionMode: 'herdr_not_installed',
      output: created.stderr,
      state: 'runtime_unavailable',
    };
  }
  if (!created.ok) return failed(created.stderr || 'Herdr could not create the workspace.');

  const result = decodeHerdrResult<{ root_pane?: { pane_id?: string }; workspace?: { workspace_id?: string } }>(
    created.stdout,
  );
  const nativePaneId = result?.root_pane?.pane_id;
  if (typeof nativePaneId !== 'string' || !HERDR_PANE_ID_REGEX.test(nativePaneId)) {
    const workspaceId = result?.workspace?.workspace_id;
    if (typeof workspaceId === 'string' && /^w[A-Za-z0-9]+$/.test(workspaceId)) {
      await runHerdrCliCommandAsync(['workspace', 'close', workspaceId], 5000, machineLabel);
    }
    return failed('Herdr did not return a usable pane ID.');
  }

  const args = ['agent', 'start', input.paneId, '--kind', agentKind, '--pane', nativePaneId, '--timeout', '30000'];
  const extraCliArgs: string[] = [];

  if (agentKind === 'codex') {
    extraCliArgs.push('--sandbox', 'workspace-write');
    const missionMcp = input.multiCliMcp?.legacyMissionMcp ?? input.mcp;
    if (missionMcp) {
      extraCliArgs.push(
        '-c',
        `mcp_servers.vdo_mission.url=${JSON.stringify(missionMcp.endpoint)}`,
        '-c',
        `mcp_servers.vdo_mission.enabled_tools=${JSON.stringify(missionMcp.tools)}`,
        '-c',
        'mcp_servers.vdo_mission.required=true',
      );
      if (missionMcp.bearerTokenEnv) {
        extraCliArgs.push(
          '-c',
          `mcp_servers.vdo_mission.bearer_token_env_var=${JSON.stringify(missionMcp.bearerTokenEnv)}`,
        );
      }
    }
    for (const srv of (input.multiCliMcp?.httpServers ?? []).slice(0, 6)) {
      const safeKey = srv.slug.replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 32);
      if (!safeKey) continue;
      extraCliArgs.push('-c', `mcp_servers.${safeKey}.url=${JSON.stringify(srv.endpointUrl)}`);
      if (srv.tools.length > 0) {
        extraCliArgs.push('-c', `mcp_servers.${safeKey}.enabled_tools=${JSON.stringify(srv.tools)}`);
      }
    }
  } else if (agentKind === 'claude' && input.multiCliMcp?.mcpConfigFilePath) {
    extraCliArgs.push('--mcp-config', input.multiCliMcp.mcpConfigFilePath);
  }
  for (const arg of input.cliArgs ?? []) {
    if (typeof arg === 'string' && arg.length > 0 && arg.length <= 200 && !/[\0\r\n]/.test(arg)) extraCliArgs.push(arg);
  }

  if (extraCliArgs.length > 0) {
    args.push('--', ...extraCliArgs);
  }

  const started = await runHerdrCliCommandAsync(args, 35_000, machineLabel, nativePaneId);
  if (!started.ok) {
    await runHerdrCliCommandAsync(['pane', 'close', nativePaneId], 5000, machineLabel, nativePaneId);
    return failed(started.stderr || 'Herdr did not detect a ready agent.');
  }

  if (input.initialPrompt) {
    const dispatch = await sendPromptToHerdrPane(nativePaneId, input.initialPrompt, machineLabel);
    if (!dispatch.ok) return { ...failed(dispatch.detail), nativePaneId };
  }

  return {
    ok: true,
    executionMode: 'live_herdr_cli',
    nativePaneId,
    output: `Herdr agent ready in pane ${nativePaneId}${machineLabel ? ` (machine=${machineLabel})` : ''}`,
    state: input.initialPrompt ? 'running' : 'idle',
  };
}

export async function sendPromptToHerdrPane(
  paneId: string,
  prompt: string,
  machineLabel?: string,
): Promise<{ ok: boolean; notInstalled?: boolean; detail: string }> {
  if (!HERDR_PANE_ID_REGEX.test(paneId)) {
    return { ok: false, detail: 'Invalid paneId' };
  }
  const safePrompt = (prompt.startsWith('-') ? ` ${prompt}` : prompt).slice(0, 4000);
  const res = await runHerdrCliCommandAsync(['agent', 'prompt', paneId, safePrompt], 12_000, machineLabel, paneId);
  if (res.notInstalled) {
    return {
      ok: false,
      notInstalled: true,
      detail:
        'Herdr binary is not installed locally — prompt recorded in session history; connect a live Herdr host to dispatch to the CLI PTY.',
    };
  }
  return {
    ok: res.ok,
    detail: res.ok ? res.stdout || `Dispatched prompt to Herdr pane ${paneId}` : res.stderr,
  };
}

export async function sendKeysToHerdrPane(
  paneId: string,
  key: HerdrControlKey,
  machineLabel?: string,
): Promise<{ ok: boolean; notInstalled?: boolean; detail: string }> {
  if (!HERDR_PANE_ID_REGEX.test(paneId)) {
    return { ok: false, detail: 'Invalid paneId' };
  }
  if (!ALLOWED_CONTROL_KEYS.has(key)) {
    return { ok: false, detail: `Key "${key}" is not in the allowed control key whitelist.` };
  }
  const res = await runHerdrCliCommandAsync(['pane', 'send-keys', paneId, key], 5000, machineLabel, paneId);
  if (res.notInstalled) {
    return { ok: false, notInstalled: true, detail: 'Herdr binary is not installed on this host.' };
  }
  return {
    ok: res.ok,
    detail: res.ok ? `Sent key "${key}" to Herdr pane ${paneId}` : res.stderr || 'Failed to send keys',
  };
}

export async function splitHerdrPane(
  paneId: string,
  direction: 'right' | 'down' = 'right',
  machineLabel?: string,
): Promise<{ ok: boolean; notInstalled?: boolean; newPaneId?: string; detail: string }> {
  if (!HERDR_PANE_ID_REGEX.test(paneId)) {
    return { ok: false, detail: 'Invalid paneId' };
  }
  const flag = direction === 'down' ? '--down' : '--right';
  const res = await runHerdrCliCommandAsync(['pane', 'split', paneId, flag], 8000, machineLabel, paneId);
  if (res.notInstalled) {
    return { ok: false, notInstalled: true, detail: 'Herdr binary is not installed on this host.' };
  }
  if (!res.ok) {
    return { ok: false, detail: res.stderr || 'Failed to split Herdr pane' };
  }
  const parsed = decodeHerdrResult<{ pane?: { pane_id?: string }; pane_id?: string }>(res.stdout);
  const newPaneId = parsed?.pane?.pane_id ?? parsed?.pane_id;
  return {
    ok: true,
    newPaneId: typeof newPaneId === 'string' && HERDR_PANE_ID_REGEX.test(newPaneId) ? newPaneId : undefined,
    detail: newPaneId ? `Split pane ${paneId} -> created ${newPaneId}` : `Split pane ${paneId} (${direction})`,
  };
}

export async function waitHerdrAgentState(
  paneId: string,
  until: 'idle' | 'blocked' | 'done' = 'idle',
  timeoutMs = 15_000,
  machineLabel?: string,
): Promise<{ ok: boolean; notInstalled?: boolean; stateHint?: HerdrSessionState; detail: string }> {
  if (!HERDR_PANE_ID_REGEX.test(paneId)) {
    return { ok: false, detail: 'Invalid paneId' };
  }
  const clampedSec = Math.max(2, Math.min(60, Math.round(timeoutMs / 1000)));
  const res = await runHerdrCliCommandAsync(
    ['agent', 'wait', paneId, '--until', until, '--timeout', String(clampedSec * 1000)],
    clampedSec * 1000 + 3000,
    machineLabel,
  );
  if (res.notInstalled) {
    return { ok: false, notInstalled: true, detail: 'Herdr binary is not installed on this host.' };
  }
  const status = decodeHerdrResult<{ agent_status?: string; status?: string }>(res.stdout);
  const mapped = mapNativeAgentStatus(status?.agent_status ?? status?.status);
  return {
    ok: res.ok,
    stateHint: mapped,
    detail: res.ok ? `Agent wait resolved (status=${mapped ?? until})` : res.stderr || 'Wait timed out',
  };
}

export async function respondToMissionMcpPrompt(
  paneId: string,
  tool: string,
  decision: 'allow' | 'deny',
  machineLabel?: string,
): Promise<boolean> {
  if (!HERDR_PANE_ID_REGEX.test(paneId) || !/^[a-zA-Z0-9_.-]{1,160}$/.test(tool)) return false;
  const screen = await runHerdrCliCommandAsync(
    ['pane', 'read', paneId, '--source', 'visible', '--format', 'text'],
    3000,
    machineLabel,
    paneId,
  );
  if (!screen.ok) return false;
  const lines = screen.stdout.split(/\r?\n/).map((line) => line.trim());
  if (
    !lines.includes(`Allow the vdo_mission MCP server to run tool "${tool}"?`) ||
    !lines.some((line) => /^›\s*1\. Allow\s+Run the tool and continue$/.test(line))
  ) {
    return false;
  }
  const sent = await sendKeysToHerdrPane(paneId, decision === 'allow' ? 'enter' : 'esc', machineLabel);
  return sent.ok;
}

export function mapNativeAgentStatus(agentStatus?: string): HerdrSessionState | undefined {
  if (!agentStatus) return undefined;
  const normalized = agentStatus.toLowerCase();
  if (normalized === 'working' || normalized === 'running') return 'running';
  if (normalized === 'blocked' || normalized === 'awaiting_input') return 'awaiting_input';
  if (normalized === 'done' || normalized === 'completed') return 'completed';
  if (normalized === 'idle') return 'idle';
  if (normalized === 'failed' || normalized === 'error') return 'failed';
  return undefined;
}

export async function captureHerdrPaneOutput(
  paneId: string,
  machineLabel?: string,
): Promise<{ ok: boolean; notInstalled?: boolean; lines: string[]; stateHint?: HerdrSessionState; error?: string }> {
  if (!HERDR_PANE_ID_REGEX.test(paneId)) {
    return { ok: false, lines: [], error: 'Invalid paneId' };
  }
  const res = await runHerdrCliCommandAsync(
    ['pane', 'read', paneId, '--source', 'recent-unwrapped', '--lines', '200', '--format', 'text'],
    8000,
    machineLabel,
    paneId,
  );
  if (res.notInstalled) {
    return {
      ok: false,
      notInstalled: true,
      lines: [],
      stateHint: 'runtime_unavailable',
      error: 'Herdr binary is not installed on this host.',
    };
  }
  if (!res.ok) {
    return { ok: false, lines: [], error: res.stderr };
  }
  const lines = res.stdout.split(/\r?\n/).filter((l) => l.length > 0).slice(-200);
  const status = await runHerdrCliCommandAsync(['agent', 'get', paneId], 3000, machineLabel, paneId);
  const agentStatus = status.ok
    ? decodeHerdrResult<{ agent?: { agent_status?: string }; agent_status?: string }>(status.stdout)?.agent
        ?.agent_status ??
      decodeHerdrResult<{ agent_status?: string }>(status.stdout)?.agent_status
    : undefined;
  return { ok: true, lines, stateHint: mapNativeAgentStatus(agentStatus) };
}

export interface DiscoveredHerdrPane {
  paneId: string;
  cwd?: string;
  title?: string;
  agentKind?: string;
  agentStatus?: string;
}

export async function listHerdrPanesAndAgents(machineLabel?: string): Promise<{
  ok: boolean;
  notInstalled?: boolean;
  panes: DiscoveredHerdrPane[];
  error?: string;
}> {
  const [panesRes, agentsRes] = await Promise.all([
    runHerdrCliCommandAsync(['pane', 'list'], 5000, machineLabel),
    runHerdrCliCommandAsync(['agent', 'list'], 5000, machineLabel),
  ]);
  if (panesRes.notInstalled) {
    return { ok: false, notInstalled: true, panes: [], error: panesRes.stderr };
  }
  if (!panesRes.ok) {
    return { ok: false, panes: [], error: panesRes.stderr || 'Failed to list Herdr panes' };
  }

  const rawPanes =
    decodeHerdrResult<{
      panes?: Array<{ pane_id?: string; cwd?: string; title?: string; label?: string }>;
    }>(panesRes.stdout)?.panes ?? [];

  const rawAgents = agentsRes.ok
    ? decodeHerdrResult<{
        agents?: Array<{ pane_id?: string; kind?: string; agent_kind?: string; agent_status?: string; status?: string; name?: string }>;
      }>(agentsRes.stdout)?.agents ?? []
    : [];

  const agentByPane = new Map(
    rawAgents
      .filter((a) => typeof a.pane_id === 'string')
      .map((a) => [a.pane_id as string, a]),
  );

  const panes: DiscoveredHerdrPane[] = [];
  for (const p of rawPanes) {
    if (typeof p.pane_id !== 'string' || !HERDR_PANE_ID_REGEX.test(p.pane_id)) continue;
    const ag = agentByPane.get(p.pane_id);
    panes.push({
      paneId: p.pane_id,
      cwd: typeof p.cwd === 'string' ? p.cwd : undefined,
      title: typeof ag?.name === 'string' ? ag.name : typeof p.title === 'string' ? p.title : p.label,
      agentKind: typeof ag?.kind === 'string' ? ag.kind : typeof ag?.agent_kind === 'string' ? ag.agent_kind : undefined,
      agentStatus:
        typeof ag?.agent_status === 'string'
          ? ag.agent_status
          : typeof ag?.status === 'string'
            ? ag.status
            : undefined,
    });
  }

  return { ok: true, panes };
}
export async function stopHerdrPane(
  paneId: string,
  machineLabel?: string,
): Promise<{ ok: boolean; notInstalled?: boolean; detail: string }> {
  if (!HERDR_PANE_ID_REGEX.test(paneId)) return { ok: false, detail: 'Invalid paneId' };
  const res = await runHerdrCliCommandAsync(['pane', 'close', paneId], 6000, machineLabel, paneId);
  if (res.notInstalled) {
    return { ok: false, notInstalled: true, detail: 'Herdr is unavailable; stop could not be verified.' };
  }
  return { ok: res.ok, detail: res.ok ? `Stopped Herdr pane ${paneId}` : res.stderr };
}

/**
 * Pure routing engine: maps Central Brain OrchestrationPlan vertical steps to the optimal
 * Herdr coding CLI.
 */
export function buildHerdrPlanRouting(plan: OrchestrationPlan): HerdrRoutingRecommendation[] {
  const catalogById = new Map(HERDR_CLI_DEFINITIONS.map((c) => [c.id, c]));

  const pickCliId = (verticalId: string): { cliId: string; rationale: string } => {
    switch (verticalId) {
      case 'v02-backend':
      case 'v06-database':
        return {
          cliId: 'claude-code',
          rationale: 'Backend & data layer engineering routed to Claude Code (full session resume + multi-file edits).',
        };
      case 'v03-frontend':
      case 'v10-product-ux':
        return {
          cliId: 'codex-cli',
          rationale: 'Frontend & UI implementation routed to Codex CLI (full session resume + fast component iteration).',
        };
      case 'v04-security':
      case 'v09-code-review':
        return {
          cliId: 'opencode',
          rationale: 'Independent Security & Code Review routed to OpenCode (model separation from coding agent).',
        };
      case 'v01-architecture':
      case 'v11-documentation':
      case 'v08-ai-agents':
        return {
          cliId: 'gemini-cli',
          rationale: 'Architecture & cross-repo documentation routed to Gemini CLI (long-context comprehension).',
        };
      case 'v05-devops':
      case 'v12-release':
        return {
          cliId: 'github-copilot-cli',
          rationale: 'DevOps & GitHub CI/CD release operations routed to GitHub Copilot CLI (terminal-state tracked).',
        };
      default:
        return {
          cliId: 'amp',
          rationale: 'QA & general verification routed to Amp CLI (full session resume).',
        };
    }
  };

  return plan.steps.map((step) => {
    const choice = pickCliId(step.verticalId);
    const def = catalogById.get(choice.cliId) ?? HERDR_CLI_DEFINITIONS[0];
    return {
      stepId: step.id,
      stepTitle: step.title,
      verticalId: step.verticalId,
      recommendedCliId: def.id,
      recommendedCliName: def.name,
      supportTier: def.supportTier,
      rationale: choice.rationale,
    };
  });
}

/**
 * Extracts real token usage and USD cost telemetry from Claude Code, Codex CLI,
 * Gemini CLI, and OpenCode terminal transcripts.
 */
export function extractTelemetryFromHerdrOutput(lines: string[]): HerdrUsageTelemetry | null {
  const joined = lines.join('\n');
  if (!joined.trim()) return null;

  const parseNum = (raw: string): number => {
    const cleaned = raw.replace(/,/g, '').trim().toLowerCase();
    if (cleaned.endsWith('k')) return Math.round(parseFloat(cleaned.slice(0, -1)) * 1000);
    if (cleaned.endsWith('m')) return Math.round(parseFloat(cleaned.slice(0, -1)) * 1_000_000);
    const n = Number(cleaned);
    return Number.isFinite(n) ? Math.round(n) : 0;
  };

  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let estimatedCostUsd = 0;

  const inMatches = [
    ...joined.matchAll(/(?:input|prompt)\s*tokens?\s*[:=]\s*([0-9][0-9,.]*[km]?)/gi),
    ...joined.matchAll(/([0-9][0-9,.]*[km]?)\s+(?:input|prompt)\s*tokens?/gi),
  ];
  const outMatches = [
    ...joined.matchAll(/(?:output|completion)\s*tokens?\s*[:=]\s*([0-9][0-9,.]*[km]?)/gi),
    ...joined.matchAll(/([0-9][0-9,.]*[km]?)\s+(?:output|completion)\s*tokens?/gi),
  ];
  const totMatches = [
    ...joined.matchAll(/(?:total\s*tokens?|tokens?\s*used)\s*[:=]\s*([0-9][0-9,.]*[km]?)/gi),
    ...joined.matchAll(/([0-9][0-9,.]*[km]?)\s+total\s*tokens?/gi),
  ];
  const costMatches = [...joined.matchAll(/(?:total\s*cost|session\s*cost|cost)\s*[:=]?\s*\$([0-9]+(?:\.[0-9]+)?)/gi)];

  if (inMatches.length > 0) inputTokens = parseNum(inMatches[inMatches.length - 1][1]);
  if (outMatches.length > 0) outputTokens = parseNum(outMatches[outMatches.length - 1][1]);
  if (totMatches.length > 0) totalTokens = parseNum(totMatches[totMatches.length - 1][1]);
  if (costMatches.length > 0) {
    const c = Number(costMatches[costMatches.length - 1][1]);
    if (Number.isFinite(c) && c >= 0 && c < 10_000) estimatedCostUsd = Number(c.toFixed(4));
  }

  if (totalTokens === 0 && (inputTokens > 0 || outputTokens > 0)) {
    totalTokens = inputTokens + outputTokens;
  }
  if (totalTokens === 0 && estimatedCostUsd === 0) return null;

  if (estimatedCostUsd === 0 && totalTokens > 0) {
    // Conservative fallback estimation when CLI logs tokens without explicit USD cost
    const est = (inputTokens * 0.000003) + (outputTokens * 0.000015) + (inputTokens === 0 && outputTokens === 0 ? totalTokens * 0.000006 : 0);
    estimatedCostUsd = Number(est.toFixed(4));
  }

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    estimatedCostUsd,
    lastParsedAt: nowIso(),
  };
}

/**
 * Parses captured Herdr terminal output into structured, secret-redacted engineering evidence.
 */
export function extractStructuredEvidenceFromTerminal(
  buffer: HerdrTerminalLine[],
): HerdrStructuredEvidence {
  const joined = buffer.map((l) => redactSecrets(l.text)).join('\n');
  const fileMatches = joined.match(/(?:src|convex|scripts|tests|app|packages)\/[a-zA-Z0-9._/-]+\.[a-zA-Z0-9]{1,8}/g) ?? [];
  const detectedFiles = Array.from(new Set(fileMatches)).slice(0, 20);

  const cmdMatches = buffer
    .filter((l) => l.stream === 'prompt' || /^\s*(\$|npm |pnpm |bun |npx |pytest |cargo |git )/.test(l.text))
    .map((l) => redactSecrets(l.text).slice(0, 140));
  const detectedCommands = Array.from(new Set(cmdMatches)).slice(0, 15);

  const testsMentioned = /\b(vitest|jest|pytest|cargo test|tests? passed|0 failed|passing)\b/i.test(joined);
  const errorsDetected = buffer
    .filter((l) => l.stream === 'stderr' || /\b(error:|failed|exception|traceback|fatal)\b/i.test(l.text))
    .map((l) => redactSecrets(l.text).slice(0, 180))
    .slice(0, 10);

  const summary = `Collected ${buffer.length} terminal line(s): ${detectedFiles.length} file ref(s), ${detectedCommands.length} command/prompt(s), testsMentioned=${testsMentioned}, errors=${errorsDetected.length}.`;

  return {
    extractedAt: nowIso(),
    summary,
    detectedFiles,
    detectedCommands,
    testsMentioned,
    errorsDetected,
  };
}

export interface HerdrOsc7501Event {
  raw: string;
  nativeStatus?: 'working' | 'blocked' | 'done' | 'idle';
  mappedState?: HerdrSessionState;
  title?: string;
  agent?: string;
}

/**
 * Parses Herdr OSC 7501 terminal escape sequences emitted by herdr-core / CLI adapters:
 *   ESC ] 7501 ; key=value ; ... BEL   (or ST = ESC \)
 */
export function parseHerdrOsc7501Events(rawOutput: string): HerdrOsc7501Event[] {
  if (!rawOutput || !rawOutput.includes('7501;')) return [];
  const events: HerdrOsc7501Event[] = [];
  const regex = /\x1b\]7501;([^\x07\x1b]+)(?:\x07|\x1b\\)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(rawOutput)) !== null) {
    const body = match[1].trim();
    const kv: Record<string, string> = {};
    for (const part of body.split(';')) {
      const eq = part.indexOf('=');
      if (eq > 0) {
        kv[part.slice(0, eq).trim().toLowerCase()] = part.slice(eq + 1).trim();
      } else if (part.trim()) {
        kv.status = part.trim().toLowerCase();
      }
    }
    const rawStatus = (kv.status || kv.state || '').toLowerCase();
    let nativeStatus: HerdrOsc7501Event['nativeStatus'];
    let mappedState: HerdrSessionState | undefined;
    if (rawStatus === 'working' || rawStatus === 'running' || rawStatus === 'busy') {
      nativeStatus = 'working';
      mappedState = 'running';
    } else if (rawStatus === 'blocked' || rawStatus === 'waiting' || rawStatus === 'needs_input') {
      nativeStatus = 'blocked';
      mappedState = 'awaiting_input';
    } else if (rawStatus === 'done' || rawStatus === 'completed' || rawStatus === 'finished') {
      nativeStatus = 'done';
      mappedState = 'completed';
    } else if (rawStatus === 'idle' || rawStatus === 'ready') {
      nativeStatus = 'idle';
      mappedState = 'idle';
    }
    events.push({
      raw: body.slice(0, 200),
      nativeStatus,
      mappedState,
      title: kv.title ? kv.title.slice(0, 120) : undefined,
      agent: kv.agent ? kv.agent.slice(0, 64) : undefined,
    });
  }
  return events;
}

/**
 * Sends a direct line-delimited JSON-RPC request over the herdr-core Unix Domain Socket
 * when available, avoiding CLI process spawn latency.
 */
export async function sendHerdrSocketRequest(
  method: string,
  params?: Record<string, unknown>,
  socketPathOverride?: string,
  timeoutMs = 2500,
): Promise<{ ok: boolean; result?: unknown; error?: string; socketPath?: string }> {
  const socketPath =
    socketPathOverride ||
    process.env.HERDR_SOCKET_PATH?.trim() ||
    resolveHerdrSocketCandidates().find((candidate) => existsSync(candidate));

  if (!socketPath || !existsSync(socketPath)) {
    return { ok: false, error: 'Herdr Unix socket is not present on this host.' };
  }

  return await new Promise((resolvePromise) => {
    let settled = false;
    let buf = '';
    const reqId = `kepler-${Date.now()}`;
    const finish = (payload: { ok: boolean; result?: unknown; error?: string; socketPath?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock.destroy();
      } catch {
        // Ignore teardown
      }
      resolvePromise(payload);
    };

    const sock = createConnection(socketPath);
    const timer = setTimeout(() => {
      finish({ ok: false, socketPath, error: `Herdr socket request "${method}" timed out after ${timeoutMs}ms.` });
    }, timeoutMs);

    sock.on('error', (err) => {
      finish({ ok: false, socketPath, error: redactSecrets(err.message) });
    });

    sock.on('connect', () => {
      try {
        sock.write(`${JSON.stringify({ jsonrpc: '2.0', id: reqId, method, params: params ?? {} })}\n`);
      } catch (err) {
        finish({ ok: false, socketPath, error: err instanceof Error ? err.message : 'Socket write failed' });
      }
    });

    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        try {
          const parsed = JSON.parse(line) as { result?: unknown; error?: { message?: string } };
          if (parsed.error) {
            finish({ ok: false, socketPath, error: parsed.error.message || 'Herdr socket RPC error' });
          } else {
            finish({ ok: true, socketPath, result: parsed.result ?? parsed });
          }
        } catch {
          finish({ ok: true, socketPath, result: line });
        }
      }
    });
  });
}

function resolveHerdrSocketCandidates(): string[] {
  const xdg = process.env.XDG_RUNTIME_DIR?.trim();
  const home = process.env.HOME?.trim();
  return [
    ...(xdg ? [resolve(xdg, 'herdr.sock'), resolve(xdg, 'herdr', 'herdr.sock')] : []),
    ...(home ? [resolve(home, '.herdr', 'herdr.sock')] : []),
    '/tmp/herdr.sock',
  ];
}

export async function focusHerdrPane(
  paneId: string,
  machineLabel?: string,
): Promise<{ ok: boolean; detail: string }> {
  if (!HERDR_PANE_ID_REGEX.test(paneId)) {
    return { ok: false, detail: 'Invalid Herdr pane ID format.' };
  }
  const res = await runHerdrCliCommandAsync(['pane', 'focus', paneId], 8000, machineLabel, paneId);
  return {
    ok: res.ok,
    detail: res.ok ? `Focused Herdr pane ${paneId}.` : res.stderr || 'Failed to focus pane.',
  };
}

export async function listHerdrWorkspaces(
  machineLabel?: string,
): Promise<{ ok: boolean; workspaces: Array<{ id: string; name?: string; path?: string }>; error?: string }> {
  const res = await runHerdrCliCommandAsync(['workspace', 'list', '--json'], 8000, machineLabel);
  if (!res.ok) {
    return { ok: false, workspaces: [], error: res.stderr || 'Failed to list workspaces' };
  }
  try {
    const parsed = JSON.parse(res.stdout) as unknown;
    const arr = Array.isArray(parsed)
      ? parsed
      : Array.isArray((parsed as Record<string, unknown>)?.workspaces)
        ? ((parsed as Record<string, unknown>).workspaces as unknown[])
        : [];
    const workspaces = arr
      .filter((w): w is Record<string, unknown> => Boolean(w && typeof w === 'object'))
      .map((w) => ({
        id: String(w.id ?? w.workspace_id ?? ''),
        name: typeof w.name === 'string' ? w.name : undefined,
        path: typeof w.path === 'string' ? w.path : typeof w.cwd === 'string' ? w.cwd : undefined,
      }))
      .filter((w) => w.id);
    return { ok: true, workspaces };
  } catch {
    return { ok: true, workspaces: [] };
  }
}

