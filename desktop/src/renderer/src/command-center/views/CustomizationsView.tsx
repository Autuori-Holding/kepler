import { useEffect, useMemo, useState, type FormEvent, type ReactElement } from 'react';
import {
  ArrowLeft,
  BookOpen,
  Check,
  ChevronRight,
  Cloud,
  Code2,
  CreditCard,
  Database,
  ExternalLink,
  FileCode2,
  Flame,
  PenTool,
  FlaskConical,
  GitBranch,
  Globe2,
  HeartPulse,
  KeyRound,
  Layers,
  MoreVertical,
  Network,
  Palette,
  Plug,
  Plus,
  Power,
  Puzzle,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  Sparkles,
  Trash2,
  Webhook,
  Workflow,
  Wrench,
} from 'lucide-react';
import type {
  Agent,
  AgentRun,
  EngineeringVertical,
  IntegrationId,
  IntegrationPublic,
  MemoryEntry,
  ModelRoute,
  OrchestrationPlan,
  Project,
  Repository,
  Task,
  UserPublic,
} from '../../../../shared/commandCenter';
import {
  type InstalledPlugin,
  type JsonHookEvent,
  type KeplerJsonHook,
  type LiveMarketplaceItem,
  type OfficialMarketSource,
} from '../../../../shared/storeCatalog';
import { api } from '../apiClient';
import type { MissionRuntimeBridge } from '../missionRuntimeTypes';
import type { AutCirThemeId } from '../themes';
import { RepoStudyKnowledgeHub } from '../components/RepoStudyKnowledgeHub';
import { SkillsMarketplaceView } from '../components/SkillsMarketplaceView';
import { SideSheet } from '../components/UiStates';
import { MarketTabs } from '../components/MarketTabs';
import { AgentsHubView, type AgentsHubTab } from './AgentsHubView';

export type CustomizationsSubView = 'main' | 'skills_rules' | 'custom_agents' | 'mcp_servers' | 'orchestrator';
type MainScope = 'marketplace' | 'installed';
type SkillsRulesTab = 'skills' | 'rules' | 'policies' | 'hooks';

export interface CustomizationsViewProps {
  subView: CustomizationsSubView;
  onChangeSubView: (sub: CustomizationsSubView) => void;
  agentsTab: AgentsHubTab;
  onChangeAgentsTab: (tab: AgentsHubTab) => void;
  activeThemeId: AutCirThemeId;
  onSelectTheme: (themeId: AutCirThemeId) => void;
  projects: Project[];
  repositories: Repository[];
  focusedProjectId?: string;
  agents: Agent[];
  runs: AgentRun[];
  verticals: EngineeringVertical[];
  plans: OrchestrationPlan[];
  tasks: Task[];
  memoryEntries: MemoryEntry[];
  modelRoutes: ModelRoute[];
  integrations: IntegrationPublic[];
  currentUser: UserPublic;
  runtime: MissionRuntimeBridge;
  onRefresh: () => Promise<void>;
  onToast: (msg: string) => void;
}

interface UnifiedPluginCard {
  key: string;
  kind: 'integration' | 'installed_plugin' | 'marketplace_item';
  name: string;
  description: string;
  meta?: string;
  tag?: { label: string; tone: 'warn' | 'muted' | 'ok' };
  iconKey: string;
  integration?: IntegrationPublic;
  installedPlugin?: InstalledPlugin;
  marketplaceItem?: LiveMarketplaceItem;
  alreadyInstalled?: boolean;
}

const MARKET_SOURCES: Array<{ id: OfficialMarketSource; label: string }> = [
  { id: 'all', label: 'All Official' },
  { id: 'antigravity', label: 'Antigravity' },
  { id: 'mcp_market', label: 'MCP Market' },
  { id: 'anthropic', label: 'Claude / Anthropic' },
  { id: 'openai', label: 'OpenAI' },
  { id: 'google', label: 'Google' },
  { id: 'skills_market', label: 'Skills Market' },
  { id: 'open_vsx', label: 'OpenVSX' },
];

const INTEGRATION_DESCRIPTIONS: Record<string, string> = {
  github: 'Search code, inspect pull requests, review diffs, and manage repository webhooks.',
  slack: 'Deliver approval notifications, CI failure alerts, and workflow summaries to channels.',
  gemini: 'Primary reasoning, deep code generation, and multimodal inspection via Gemini API.',
  mcp: 'Connect remote HTTPS Model Context Protocol tool servers with live discovery.',
  sentry: 'Correlate production stack traces, release regressions, and real-time error spikes.',
  linear: 'Sync engineering tasks, triage issues, and link autonomous agent runs to tickets.',
  jira: 'Track sprint issues, release gates, and automated compliance transitions.',
  docker: 'Inspect container build context, Dockerfiles, and local runtime service health.',
  aws: 'Inspect cloud deployments, IAM posture, and production infrastructure telemetry.',
  eros: 'External execution telemetry & reasoning orchestrator control bridge.',
};

function renderBrandTile(iconKey: string): { icon: ReactElement; bg: string; fg: string } {
  const k = iconKey.toLowerCase();
  if (k.includes('swarm')) {
    return { icon: <Network size={18} aria-hidden="true" />, bg: '#152538', fg: '#60a5fa' };
  }
  if (k.includes('aaa-ui') || k.includes('mobbin') || k.includes('design')) {
    return { icon: <Palette size={18} aria-hidden="true" />, bg: '#211834', fg: '#c084fc' };
  }
  if (k.includes('chrome')) {
    return { icon: <Globe2 size={18} aria-hidden="true" />, bg: '#10262b', fg: '#2dd4bf' };
  }
  if (k.includes('cloudflare')) {
    return { icon: <Cloud size={18} aria-hidden="true" />, bg: '#2b1b0e', fg: '#fb923c' };
  }
  if (k.includes('figma')) {
    return { icon: <PenTool size={18} aria-hidden="true" />, bg: '#261428', fg: '#f472b6' };
  }
  if (k.includes('firebase')) {
    return { icon: <Flame size={18} aria-hidden="true" />, bg: '#2b1e0c', fg: '#fbbf24' };
  }
  if (k.includes('stripe')) {
    return { icon: <CreditCard size={18} aria-hidden="true" />, bg: '#211f45', fg: '#818cf8' };
  }
  if (k.includes('health')) {
    return { icon: <HeartPulse size={18} aria-hidden="true" />, bg: '#29141a', fg: '#fb7185' };
  }
  if (k.includes('n8n') || k.includes('workflow')) {
    return { icon: <Workflow size={18} aria-hidden="true" />, bg: '#2b151e', fg: '#f43f5e' };
  }
  if (k.includes('claude') || k.includes('anthropic')) {
    return { icon: <Sparkles size={18} aria-hidden="true" />, bg: '#2b1d14', fg: '#f59e0b' };
  }
  if (k.includes('openai') || k.includes('codex')) {
    return { icon: <Layers size={18} aria-hidden="true" />, bg: '#112520', fg: '#34d399' };
  }
  if (k.includes('knowledge') || k.includes('docs') || k.includes('skill')) {
    return { icon: <BookOpen size={18} aria-hidden="true" />, bg: '#132234', fg: '#38bdf8' };
  }
  if (k.includes('github') || k.includes('git')) {
    return { icon: <GitBranch size={18} aria-hidden="true" />, bg: '#11131a', fg: '#eceef2' };
  }
  if (k.includes('gemini') || k.includes('ai') || k.includes('elephant')) {
    return { icon: <Sparkles size={18} aria-hidden="true" />, bg: '#16243b', fg: '#60a5fa' };
  }
  if (k.includes('security') || k.includes('owasp') || k.includes('eros')) {
    return { icon: <ShieldCheck size={18} aria-hidden="true" />, bg: '#261b0e', fg: '#fbbf24' };
  }
  if (k.includes('test') || k.includes('vitest') || k.includes('playwright')) {
    return { icon: <FlaskConical size={18} aria-hidden="true" />, bg: '#11251f', fg: '#34d399' };
  }
  if (k.includes('sql') || k.includes('database') || k.includes('postgres') || k.includes('supabase')) {
    return { icon: <Database size={18} aria-hidden="true" />, bg: '#162138', fg: '#60a5fa' };
  }
  if (k.includes('typescript') || k.includes('language') || k.includes('rust') || k.includes('web')) {
    return { icon: <Code2 size={18} aria-hidden="true" />, bg: '#142533', fg: '#38bdf8' };
  }
  if (k.includes('docker') || k.includes('devops') || k.includes('aws') || k.includes('cloud')) {
    return { icon: <Server size={18} aria-hidden="true" />, bg: '#2b180e', fg: '#fb923c' };
  }
  if (k.includes('mcp')) {
    return { icon: <Plug size={18} aria-hidden="true" />, bg: '#1e1933', fg: '#a78bfa' };
  }
  if (k.includes('lint')) {
    return { icon: <FileCode2 size={18} aria-hidden="true" />, bg: '#261524', fg: '#f472b6' };
  }
  if (k.includes('slack') || k.includes('sentry')) {
    return { icon: <Wrench size={18} aria-hidden="true" />, bg: '#2a1623', fg: '#f472b6' };
  }
  return { icon: <Puzzle size={18} aria-hidden="true" />, bg: '#1a1d26', fg: '#cbd5e1' };
}

export function CustomizationsView({
  subView,
  onChangeSubView,
  agentsTab,
  onChangeAgentsTab,
  activeThemeId,
  onSelectTheme,
  projects,
  repositories,
  focusedProjectId,
  agents,
  runs,
  verticals,
  plans,
  tasks,
  memoryEntries,
  modelRoutes,
  integrations,
  currentUser: _currentUser,
  runtime,
  onRefresh,
  onToast,
}: CustomizationsViewProps): ReactElement {
  const [scope, setScope] = useState<MainScope>('installed');
  const [marketSource, setMarketSource] = useState<OfficialMarketSource>('all');
  const [search, setSearch] = useState('');
  const [openMenuKey, setOpenMenuKey] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  // Live Official Marketplace items
  const [marketItems, setMarketItems] = useState<LiveMarketplaceItem[]>([]);
  const [marketLoading, setMarketLoading] = useState(false);
  const [liveRegistryReachable, setLiveRegistryReachable] = useState(false);

  // Sub-view tab for Skills & Rules (+ JSON Hooks)
  const [skillsRulesTab, setSkillsRulesTab] = useState<SkillsRulesTab>('skills');
  const [hooks, setHooks] = useState<KeplerJsonHook[]>([]);
  const [hooksLoading, setHooksLoading] = useState(false);
  const [hookName, setHookName] = useState('');
  const [hookEvent, setHookEvent] = useState<JsonHookEvent>('on_swarm_complete');
  const [hookMatcher, setHookMatcher] = useState('*');
  const [hookAction, setHookAction] = useState<KeplerJsonHook['actionType']>('append_audit');
  const [hookTargetUrl, setHookTargetUrl] = useState('');
  const [hookNote, setHookNote] = useState('');
  const [creatingHook, setCreatingHook] = useState(false);

  // Configure integration SideSheet
  const [configIntegration, setConfigIntegration] = useState<IntegrationPublic | null>(null);
  const [endpointDraft, setEndpointDraft] = useState('');
  const [secretDraft, setSecretDraft] = useState('');
  const [savingIntegration, setSavingIntegration] = useState(false);

  // Configure Plugin SideSheet (AES-256-GCM vault + endpoint URL)
  const [configPlugin, setConfigPlugin] = useState<InstalledPlugin | null>(null);
  const [pluginEndpointDraft, setPluginEndpointDraft] = useState('');
  const [pluginSecretDraft, setPluginSecretDraft] = useState('');
  const [savingPluginConfig, setSavingPluginConfig] = useState(false);

  // Custom Plugin SideSheet
  const [showAddPlugin, setShowAddPlugin] = useState(false);
  const [pluginName, setPluginName] = useState('');
  const [pluginPublisher, setPluginPublisher] = useState('custom');
  const [pluginDesc, setPluginDesc] = useState('');
  const [pluginCategory, setPluginCategory] = useState<InstalledPlugin['category']>('devops');
  const [pluginCaps, setPluginCaps] = useState('lint, diagnostics');
  const [creatingPlugin, setCreatingPlugin] = useState(false);

  useEffect(() => {
    if (!openMenuKey) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpenMenuKey(null);
      }
    };
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target?.closest('.kp-ag-cust-popover') && !target?.closest('.kp-ag-cust-more')) {
        setOpenMenuKey(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('mousedown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('mousedown', onPointerDown);
    };
  }, [openMenuKey]);

  // Fetch live multi-ecosystem official marketplace when Marketplace tab is active
  useEffect(() => {
    if (subView !== 'main' || scope !== 'marketplace') return;
    let cancelled = false;
    const timer = setTimeout(() => {
      setMarketLoading(true);
      void api
        .searchOfficialMarketplace({ source: marketSource, q: search.trim(), live: true })
        .then((res) => {
          if (cancelled) return;
          setMarketItems(res.items);
          setLiveRegistryReachable(res.liveRegistryReachable);
        })
        .catch(() => {
          if (!cancelled) setMarketItems([]);
        })
        .finally(() => {
          if (!cancelled) setMarketLoading(false);
        });
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [subView, scope, marketSource, search]);

  // Load JSON Hooks when Skills & Rules is opened
  useEffect(() => {
    if (subView !== 'skills_rules') return;
    let cancelled = false;
    setHooksLoading(true);
    void api
      .getStoreHooks()
      .then((res) => {
        if (!cancelled) setHooks(res.hooks);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setHooksLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [subView]);

  const installedPluginSlugs = useMemo(
    () => new Set(runtime.storePlugins.map((p) => p.slug.toLowerCase())),
    [runtime.storePlugins],
  );
  const installedMcpSlugs = useMemo(
    () => new Set(runtime.storeMcpServers.map((m) => m.slug.toLowerCase())),
    [runtime.storeMcpServers],
  );
  const installedSkillSlugs = useMemo(
    () => new Set(runtime.governorSkills.map((s) => s.slug.toLowerCase())),
    [runtime.governorSkills],
  );

  const cards = useMemo<UnifiedPluginCard[]>(() => {
    const q = search.trim().toLowerCase();
    const list: UnifiedPluginCard[] = [];

    if (scope === 'installed') {
      const sortedPlugins = [...runtime.storePlugins].sort((a, b) => a.name.localeCompare(b.name));
      for (const plugin of sortedPlugins) {
        let tag: UnifiedPluginCard['tag'];
        if (!plugin.enabled) {
          tag = { label: 'Disabled', tone: 'muted' };
        } else if (plugin.setupRequired && !plugin.configured && !plugin.hasSecret) {
          tag = { label: 'Setup required', tone: 'warn' };
        } else if (plugin.slug === 'swarm') {
          tag = { label: 'Built In', tone: 'muted' };
        }
        list.push({
          key: `plg:${plugin.id}`,
          kind: 'installed_plugin',
          name: plugin.name,
          description: plugin.description,
          tag,
          iconKey: `${plugin.slug} ${plugin.category} ${plugin.ecosystem ?? ''}`,
          installedPlugin: plugin,
        });
      }

      // Append configured workspace integrations not duplicated by plugins
      const pluginNamesLower = new Set(sortedPlugins.map((p) => p.name.toLowerCase()));
      for (const integ of integrations) {
        if (integ.status === 'not_implemented' || pluginNamesLower.has(integ.name.toLowerCase())) continue;
        const desc =
          INTEGRATION_DESCRIPTIONS[integ.id] ||
          integ.description ||
          integ.lastError ||
          `Workspace integration for ${integ.name}`;
        let tag: UnifiedPluginCard['tag'];
        if (integ.status === 'error') {
          tag = { label: 'Error', tone: 'warn' };
        } else if (integ.status !== 'connected') {
          tag = { label: 'Setup required', tone: 'warn' };
        }
        list.push({
          key: `int:${integ.id}`,
          kind: 'integration',
          name: integ.name,
          description: desc,
          tag,
          iconKey: `${integ.id} ${integ.name}`,
          integration: integ,
        });
      }
      if (!q) return list;
      return list.filter((c) => `${c.name} ${c.description} ${c.tag?.label ?? ''}`.toLowerCase().includes(q));
    }

    for (const item of marketItems) {
      const slugLower = item.slug.toLowerCase();
      const isInstalled =
        item.kind === 'plugin'
          ? installedPluginSlugs.has(slugLower)
          : item.kind === 'mcp'
            ? installedMcpSlugs.has(slugLower)
            : installedSkillSlugs.has(slugLower);
      const kindLabel = item.kind === 'mcp' ? 'MCP' : item.kind === 'skill' ? 'SKILL.md' : 'Plugin';
      const sourceLabel = item.liveFromRegistry ? `${item.publisher} · Live` : `${item.publisher} · ${kindLabel}`;
      list.push({
        key: item.id,
        kind: 'marketplace_item',
        name: item.name,
        description: item.description,
        meta: sourceLabel,
        tag: isInstalled
          ? { label: 'Installed', tone: 'ok' }
          : item.mcpAppSpec
            ? { label: item.mcpAppSpec, tone: 'muted' }
            : item.liveFromRegistry
              ? { label: 'Live', tone: 'muted' }
              : undefined,
        iconKey: `${item.slug} ${item.source} ${item.category} ${item.kind}`,
        marketplaceItem: item,
        alreadyInstalled: isInstalled,
      });
    }
    return list;
  }, [
    scope,
    integrations,
    runtime.storePlugins,
    marketItems,
    installedPluginSlugs,
    installedMcpSlugs,
    installedSkillSlugs,
    search,
  ]);

  const rulesCount = useMemo(
    () => memoryEntries.filter((m) => m.status === 'active').length,
    [memoryEntries],
  );
  const skillsAndRulesCount = runtime.governorSkills.length + rulesCount;
  const customAgentsCount = (agents.length > 0 ? agents.length : runtime.herdrAgents.length) + verticals.length;
  const mcpCount = runtime.storeMcpServers.length;

  async function handleSaveIntegration(e: FormEvent): Promise<void> {
    e.preventDefault();
    if (!configIntegration) return;
    setSavingIntegration(true);
    try {
      await api.configureIntegration(configIntegration.id as IntegrationId, {
        endpointUrl: endpointDraft.trim() || undefined,
        secret: secretDraft.trim() || undefined,
      });
      await Promise.all([onRefresh(), runtime.onRefreshMission()]);
      onToast(`Saved configuration for ${configIntegration.name}`);
      setConfigIntegration(null);
      setSecretDraft('');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to save integration');
    } finally {
      setSavingIntegration(false);
    }
  }

  async function handleSavePluginConfig(e: FormEvent): Promise<void> {
    e.preventDefault();
    if (!configPlugin) return;
    setSavingPluginConfig(true);
    try {
      await api.updateStorePlugin(configPlugin.id, {
        endpointUrl: pluginEndpointDraft.trim(),
      });
      if (pluginSecretDraft.trim()) {
        await api.setStorePluginSecret(configPlugin.id, {
          secret: pluginSecretDraft.trim(),
          secretEnvVar: configPlugin.secretEnvVar,
        });
      }
      await runtime.onRefreshStore();
      onToast(`Saved secure configuration for ${configPlugin.name}`);
      setConfigPlugin(null);
      setPluginSecretDraft('');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to configure plugin');
    } finally {
      setSavingPluginConfig(false);
    }
  }

  async function handleClearPluginSecret(plugin: InstalledPlugin): Promise<void> {
    setSavingPluginConfig(true);
    try {
      await api.clearStorePluginSecret(plugin.id);
      await runtime.onRefreshStore();
      setConfigPlugin((cur) => (cur ? { ...cur, hasSecret: false, configured: Boolean(cur.endpointUrl) } : null));
      onToast(`Cleared vaulted credential for ${plugin.name}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to clear secret');
    } finally {
      setSavingPluginConfig(false);
    }
  }

  async function handleTestIntegration(integ: IntegrationPublic): Promise<void> {
    setBusyKey(`int:${integ.id}`);
    try {
      const res = await api.testIntegration(integ.id as IntegrationId);
      await Promise.all([onRefresh(), runtime.onRefreshMission()]);
      onToast(
        res.ok
          ? `${integ.name} connected successfully.`
          : `${integ.name}: ${res.integration.lastError || 'check credentials'}`,
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Connection test failed');
    } finally {
      setBusyKey(null);
    }
  }

  async function handleDisconnectIntegration(integ: IntegrationPublic): Promise<void> {
    setBusyKey(`int:${integ.id}`);
    try {
      await api.disconnectIntegration(integ.id as IntegrationId);
      await Promise.all([onRefresh(), runtime.onRefreshMission()]);
      onToast(`Disconnected ${integ.name}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to disconnect integration');
    } finally {
      setBusyKey(null);
    }
  }

  async function handleTogglePlugin(plugin: InstalledPlugin): Promise<void> {
    setBusyKey(`plg:${plugin.id}`);
    try {
      await api.updateStorePlugin(plugin.id, { enabled: !plugin.enabled });
      await runtime.onRefreshStore();
      onToast(`${plugin.name} ${plugin.enabled ? 'disabled' : 'enabled'}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to update plugin');
    } finally {
      setBusyKey(null);
    }
  }

  async function handleRemovePlugin(plugin: InstalledPlugin): Promise<void> {
    setBusyKey(`plg:${plugin.id}`);
    try {
      await api.deleteStorePlugin(plugin.id);
      await runtime.onRefreshStore();
      onToast(`Removed ${plugin.name}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to remove plugin');
    } finally {
      setBusyKey(null);
    }
  }

  async function handleInstallMarketplaceItem(item: LiveMarketplaceItem): Promise<void> {
    setBusyKey(item.id);
    try {
      if (item.kind === 'mcp') {
        await api.installStoreMcpServer({
          curatedSlug: item.liveFromRegistry ? undefined : item.slug,
          name: item.name,
          slug: item.slug,
          description: item.description,
          transport: item.transport || (item.endpointUrl ? 'http' : 'stdio'),
          endpointUrl: item.endpointUrl,
          command: item.command,
          tools: item.tools,
          source: item.liveFromRegistry ? 'registry' : 'curated',
        });
        await runtime.onRefreshStore();
        onToast(`Installed MCP Server "${item.name}"`);
      } else if (item.kind === 'skill') {
        const res = await api.installMarketplaceSkill({
          slug: item.slug,
          name: item.name,
          publisher: item.publisher,
          description: item.description,
          tags: item.tags,
          rawSkillUrl: item.rawSkillUrl,
          markdownBody: item.markdownBody,
        });
        await runtime.onRefreshMission();
        onToast(`Installed SKILL.md "${res.skill.name}"${res.fetchedLive ? ' (live from GitHub)' : ''}`);
      } else {
        await api.installStorePlugin({
          curatedSlug: item.liveFromRegistry ? undefined : item.slug,
          name: item.name,
          slug: item.slug,
          publisher: item.publisher,
          version: item.version,
          description: item.description,
          category: (item.category as InstalledPlugin['category']) || 'language',
          capabilities: item.capabilities,
          source: item.source === 'open_vsx' ? 'open_vsx' : item.source === 'anthropic' ? 'anthropic' : item.source === 'openai' ? 'openai' : item.source === 'google' ? 'google' : item.source === 'mcp_market' ? 'mcp_market' : 'antigravity',
          docsUrl: item.docsUrl,
        });
        await runtime.onRefreshStore();
        onToast(`Installed "${item.name}"`);
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : `Failed to install ${item.name}`);
    } finally {
      setBusyKey(null);
    }
  }

  async function handleCreateCustomPlugin(e: FormEvent): Promise<void> {
    e.preventDefault();
    if (!pluginName.trim()) return;
    setCreatingPlugin(true);
    try {
      const slug = pluginName
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-+|-+$/g, '');
      await api.installStorePlugin({
        name: pluginName.trim(),
        slug,
        publisher: pluginPublisher.trim() || 'custom',
        version: '1.0.0',
        description: pluginDesc.trim() || 'Custom workspace tool plugin',
        category: pluginCategory,
        capabilities: pluginCaps
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        source: 'custom',
      });
      await runtime.onRefreshStore();
      setPluginName('');
      setPluginDesc('');
      setShowAddPlugin(false);
      setScope('installed');
      onToast(`Registered custom plugin "${pluginName.trim()}"`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to register plugin');
    } finally {
      setCreatingPlugin(false);
    }
  }

  async function handleCreateHook(e: FormEvent): Promise<void> {
    e.preventDefault();
    if (!hookName.trim()) return;
    setCreatingHook(true);
    try {
      const res = await api.createStoreHook({
        name: hookName.trim(),
        event: hookEvent,
        matcher: hookMatcher.trim() || '*',
        actionType: hookAction,
        targetUrl: hookAction === 'webhook_post' ? hookTargetUrl.trim() : undefined,
        note: hookNote.trim() || undefined,
      });
      setHooks((prev) => [res.hook, ...prev]);
      setHookName('');
      setHookTargetUrl('');
      setHookNote('');
      onToast(`Created JSON Hook "${res.hook.name}"`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to create JSON hook');
    } finally {
      setCreatingHook(false);
    }
  }

  async function handleToggleHook(hook: KeplerJsonHook): Promise<void> {
    try {
      const res = await api.updateStoreHook(hook.id, { enabled: !hook.enabled });
      setHooks((prev) => prev.map((h) => (h.id === hook.id ? res.hook : h)));
      onToast(`JSON Hook "${hook.name}" ${res.hook.enabled ? 'enabled' : 'disabled'}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to update hook');
    }
  }

  async function handleDeleteHook(hook: KeplerJsonHook): Promise<void> {
    try {
      await api.deleteStoreHook(hook.id);
      setHooks((prev) => prev.filter((h) => h.id !== hook.id));
      onToast(`Deleted JSON Hook "${hook.name}"`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to delete hook');
    }
  }

  // DRILL-DOWN 1: Skills & Rules (+ JSON Hooks)
  if (subView === 'skills_rules') {
    return (
      <div className="kp-ag-cust-page">
        <header className="kp-ag-cust-header">
          <h1 className="kp-ag-cust-title">Market</h1>
          <MarketTabs
            active="skills"
            onOpen={(tab) => {
              if (tab === 'skills') return;
              if (tab === 'plugins') return onChangeSubView('main');
              onChangeAgentsTab(tab);
              onChangeSubView('custom_agents');
            }}
          />
        </header>

        <header className="kp-ag-cust-header">
          <div>
            <h1 className="kp-ag-cust-title">Skills &amp; Rules</h1>
            <p className="kp-ag-cust-subtitle">
              Open-standard SKILL.md playbooks, Central Brain lessons, tool policies, and JSON lifecycle hooks.
            </p>
          </div>

          <div className="kp-ag-segmented" role="tablist" aria-label="Skills and Rules sections">
            <button
              type="button"
              role="tab"
              aria-selected={skillsRulesTab === 'skills'}
              className={`kp-ag-seg-btn ${skillsRulesTab === 'skills' ? 'active' : ''}`}
              onClick={() => setSkillsRulesTab('skills')}
            >
              Skills ({runtime.governorSkills.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={skillsRulesTab === 'rules'}
              className={`kp-ag-seg-btn ${skillsRulesTab === 'rules' ? 'active' : ''}`}
              onClick={() => setSkillsRulesTab('rules')}
            >
              Brain Rules ({rulesCount})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={skillsRulesTab === 'policies'}
              className={`kp-ag-seg-btn ${skillsRulesTab === 'policies' ? 'active' : ''}`}
              onClick={() => setSkillsRulesTab('policies')}
            >
              Policies ({runtime.governorCapabilities.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={skillsRulesTab === 'hooks'}
              className={`kp-ag-seg-btn ${skillsRulesTab === 'hooks' ? 'active' : ''}`}
              onClick={() => setSkillsRulesTab('hooks')}
            >
              JSON Hooks ({hooks.length})
            </button>
          </div>
        </header>

        {skillsRulesTab === 'skills' && (
          <SkillsMarketplaceView
            skills={runtime.governorSkills}
            capabilities={runtime.governorCapabilities}
            mcpServers={runtime.storeMcpServers}
            plugins={runtime.storePlugins}
            activeThemeId={activeThemeId}
            allowedTabs={['skills']}
            initialTab="skills"
            hideHeader
            canGovern={runtime.canGovern}
            onSelectTheme={onSelectTheme}
            onRefreshGovernor={runtime.onRefreshMission}
            onRefreshStore={runtime.onRefreshStore}
            onToast={onToast}
          />
        )}

        {skillsRulesTab === 'rules' && (
          <RepoStudyKnowledgeHub
            projects={projects}
            repositories={repositories}
            focusedProjectId={focusedProjectId}
            memoryEntries={memoryEntries}
            reports={runtime.repoStudyReports}
            canWrite={runtime.canManage}
            hideHeader
            onRefreshAll={onRefresh}
            onRefreshReports={runtime.onRefreshStore}
            onToast={onToast}
          />
        )}

        {skillsRulesTab === 'policies' && (
          <SkillsMarketplaceView
            skills={runtime.governorSkills}
            capabilities={runtime.governorCapabilities}
            mcpServers={runtime.storeMcpServers}
            plugins={runtime.storePlugins}
            activeThemeId={activeThemeId}
            allowedTabs={['policies']}
            initialTab="policies"
            hideHeader
            canGovern={runtime.canGovern}
            onSelectTheme={onSelectTheme}
            onRefreshGovernor={runtime.onRefreshMission}
            onRefreshStore={runtime.onRefreshStore}
            onToast={onToast}
          />
        )}

        {skillsRulesTab === 'hooks' && (
          <section className="kp-ag-hooks-panel">
            {runtime.canGovern && (
              <form className="kp-ag-hooks-form" onSubmit={(e) => void handleCreateHook(e)}>
                <div className="kp-ag-hooks-form-grid">
                  <input
                    className="cc-input"
                    aria-label="Hook name"
                    placeholder="Hook name (e.g. Notify Slack on Swarm Complete)"
                    value={hookName}
                    onChange={(e) => setHookName(e.target.value)}
                    required
                  />
                  <select
                    className="cc-select"
                    aria-label="Hook event"
                    value={hookEvent}
                    onChange={(e) => setHookEvent(e.target.value as JsonHookEvent)}
                  >
                    <option value="on_swarm_complete">on_swarm_complete</option>
                    <option value="on_browser_verify">on_browser_verify</option>
                    <option value="pre_tool_use">pre_tool_use</option>
                    <option value="post_tool_use">post_tool_use</option>
                  </select>
                  <select
                    className="cc-select"
                    aria-label="Hook action"
                    value={hookAction}
                    onChange={(e) => setHookAction(e.target.value as KeplerJsonHook['actionType'])}
                  >
                    <option value="append_audit">Append Audit Event</option>
                    <option value="inject_note">Inject Guardrail Note</option>
                    <option value="webhook_post">POST Webhook (SSRF-guarded)</option>
                  </select>
                  <input
                    className="cc-input cc-mono"
                    aria-label="Matcher pattern"
                    placeholder="Matcher (e.g. * or https://*)"
                    value={hookMatcher}
                    onChange={(e) => setHookMatcher(e.target.value)}
                  />
                </div>
                <div className="kp-ag-hooks-form-row">
                  {hookAction === 'webhook_post' ? (
                    <input
                      className="cc-input cc-mono"
                      aria-label="Webhook URL"
                      placeholder="https://hooks.example.com/kepler"
                      value={hookTargetUrl}
                      onChange={(e) => setHookTargetUrl(e.target.value)}
                      required
                    />
                  ) : (
                    <input
                      className="cc-input"
                      aria-label="Hook note"
                      placeholder="Note or rule injected when this hook triggers..."
                      value={hookNote}
                      onChange={(e) => setHookNote(e.target.value)}
                    />
                  )}
                  <button type="submit" className="cc-btn cc-btn-primary cc-btn-sm" disabled={creatingHook}>
                    <Plus size={13} aria-hidden="true" />
                    <span>{creatingHook ? 'Adding…' : 'Add Hook'}</span>
                  </button>
                </div>
              </form>
            )}

            {hooksLoading ? (
              <div className="kp-ag-cust-empty">Loading JSON lifecycle hooks…</div>
            ) : hooks.length === 0 ? (
              <div className="kp-ag-cust-empty">No JSON hooks configured yet.</div>
            ) : (
              <div className="kp-ag-hooks-list" role="list">
                {hooks.map((hook) => (
                  <div key={hook.id} role="listitem" className="kp-ag-hook-row">
                    <div className="kp-ag-hook-ico">
                      <Webhook size={15} aria-hidden="true" />
                    </div>
                    <div className="kp-ag-hook-body">
                      <div className="kp-ag-hook-top">
                        <span className="kp-ag-cust-name">{hook.name}</span>
                        <span className="kp-ag-cust-tag muted cc-mono">{hook.event}</span>
                        <span className="kp-ag-cust-tag muted cc-mono">{hook.matcher}</span>
                      </div>
                      <div className="kp-ag-cust-desc">
                        {hook.note || hook.description || hook.targetUrl || hook.actionType}
                        {hook.triggerCount > 0 && (
                          <span className="cc-num"> · {hook.triggerCount} run{hook.triggerCount === 1 ? '' : 's'}</span>
                        )}
                      </div>
                    </div>
                    {runtime.canGovern && (
                      <div className="kp-ag-hook-actions">
                        <button
                          type="button"
                          className="cc-btn cc-btn-sm"
                          onClick={() => void handleToggleHook(hook)}
                        >
                          {hook.enabled ? 'Disable' : 'Enable'}
                        </button>
                        <button
                          type="button"
                          className="cc-btn cc-btn-sm"
                          aria-label={`Delete ${hook.name}`}
                          onClick={() => void handleDeleteHook(hook)}
                        >
                          <Trash2 size={13} aria-hidden="true" />
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>
        )}
      </div>
    );
  }

  // PRIMARY: the one orchestrator. It owns agents, verticals, runs and CLIs.
  if (subView === 'orchestrator') {
    return (
      <div className="kp-ag-cust-page">
        <AgentsHubView
          heading="Orchestrator"
          subtitle="One central dispatcher: plans the goal, assigns verticalized agents, supervises runs and reviews the result."
          activeTab={agentsTab}
          onTabChange={onChangeAgentsTab}
          agents={agents}
          runs={runs}
          verticals={verticals}
          plans={plans}
          memoryEntries={memoryEntries}
          projects={projects}
          repositories={repositories}
          tasks={tasks}
          modelRoutes={modelRoutes}
          runtime={runtime}
          onRefresh={onRefresh}
          onToast={onToast}
        />
      </div>
    );
  }

  // DRILL-DOWN 2: Custom Agents
  if (subView === 'custom_agents') {
    return (
      <div className="kp-ag-cust-page">
        <AgentsHubView
          onOpenPlugins={() => onChangeSubView('main')}
          onOpenSkills={() => onChangeSubView('skills_rules')}
          activeTab={agentsTab}
          onTabChange={onChangeAgentsTab}
          agents={agents}
          runs={runs}
          verticals={verticals}
          plans={plans}
          memoryEntries={memoryEntries}
          projects={projects}
          repositories={repositories}
          tasks={tasks}
          modelRoutes={modelRoutes}
          runtime={runtime}
          onRefresh={onRefresh}
          onToast={onToast}
        />
      </div>
    );
  }

  // DRILL-DOWN 3: MCP Servers
  if (subView === 'mcp_servers') {
    return (
      <div className="kp-ag-cust-page">
        <div className="kp-ag-cust-crumb-row">
          <button type="button" className="kp-ag-back-link" onClick={() => onChangeSubView('main')}>
            <ArrowLeft size={14} aria-hidden="true" />
            <span>Customizations</span>
          </button>
        </div>

        <header className="kp-ag-cust-subhead">
          <div>
            <h1 className="kp-ag-cust-title">MCP Servers</h1>
            <p className="kp-ag-cust-subtitle">
              Manage Chrome DevTools MCP, local stdio &amp; HTTPS MCP servers, SEP-1865 apps, and AES-256-GCM vault secrets.
            </p>
          </div>
        </header>

        <SkillsMarketplaceView
          skills={runtime.governorSkills}
          capabilities={runtime.governorCapabilities}
          mcpServers={runtime.storeMcpServers}
          plugins={runtime.storePlugins}
          activeThemeId={activeThemeId}
          allowedTabs={['mcp']}
          initialTab="mcp"
          hideHeader
          canGovern={runtime.canGovern}
          onSelectTheme={onSelectTheme}
          onRefreshGovernor={runtime.onRefreshMission}
          onRefreshStore={runtime.onRefreshStore}
          onToast={onToast}
        />
      </div>
    );
  }

  // PRIMARY ANTIGRAVITY CUSTOMIZATIONS SURFACE
  return (
    <div className="kp-ag-cust-page">
      <header className="kp-ag-cust-header">
        <h1 className="kp-ag-cust-title">Market</h1>
        <MarketTabs
          active="plugins"
          onOpen={(tab) => {
            if (tab === 'plugins') return;
            if (tab === 'skills') return onChangeSubView('skills_rules');
            onChangeAgentsTab(tab);
            onChangeSubView('custom_agents');
          }}
        />

        <div className="kp-ag-cust-header-right">
          <div className="kp-ag-segmented" role="tablist" aria-label="Customization catalog view">
            <button
              type="button"
              role="tab"
              aria-selected={scope === 'marketplace'}
              className={`kp-ag-seg-btn ${scope === 'marketplace' ? 'active' : ''}`}
              onClick={() => setScope('marketplace')}
            >
              Marketplace
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={scope === 'installed'}
              className={`kp-ag-seg-btn ${scope === 'installed' ? 'active' : ''}`}
              onClick={() => setScope('installed')}
            >
              Installed
            </button>
          </div>
        </div>
      </header>

      {/* Full-Width Rounded Search Bar */}
      <div className="kp-ag-cust-search">
        <Search size={15} aria-hidden="true" />
        <input
          type="search"
          aria-label="Search customizations"
          placeholder={
            scope === 'marketplace'
              ? 'Search Antigravity, Official MCP Registry, Claude, OpenAI, Google, SKILL.md, OpenVSX...'
              : 'Search customizations...'
          }
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        {scope === 'marketplace' && (
          <span className="kp-ag-market-live-meta cc-mono">
            {marketLoading ? 'Syncing…' : liveRegistryReachable ? 'Live registries' : 'Curated + Official'}
          </span>
        )}
      </div>

      {/* Multi-Ecosystem Official Marketplace Source Strip */}
      {scope === 'marketplace' && (
        <div className="kp-ag-market-sources" role="tablist" aria-label="Official marketplace ecosystems">
          {MARKET_SOURCES.map((src) => (
            <button
              key={src.id}
              type="button"
              role="tab"
              aria-selected={marketSource === src.id}
              className={`kp-ag-market-tab ${marketSource === src.id ? 'active' : ''}`}
              onClick={() => setMarketSource(src.id)}
            >
              {src.label}
            </button>
          ))}
        </div>
      )}

      {/* Borderless 2-Column Plugin & Marketplace Grid */}
      {cards.length === 0 ? (
        <div className="kp-ag-cust-empty">
          {marketLoading
            ? 'Querying official registries…'
            : `No customizations matched "${search}". Switch marketplace source or clear your query.`}
        </div>
      ) : (
        <div className="kp-ag-cust-grid" role="list" aria-label="Plugins and integrations">
          {cards.map((card) => {
            const tile = renderBrandTile(card.iconKey);
            const isMenuOpen = openMenuKey === card.key;
            const isBusy = busyKey === card.key;
            const isDisabledPlugin = card.kind === 'installed_plugin' && !card.installedPlugin?.enabled;

            return (
              <div
                key={card.key}
                role="listitem"
                className={`kp-ag-cust-item ${isMenuOpen ? 'menu-open' : ''}`}
              >
                <div
                  className="kp-ag-cust-icon"
                  style={{
                    background: tile.bg,
                    color: tile.fg,
                    opacity: isDisabledPlugin ? 0.55 : 1,
                  }}
                >
                  {tile.icon}
                </div>

                <div
                  className="kp-ag-cust-body"
                  onClick={() => {
                    if (card.kind === 'integration' && card.integration) {
                      setConfigIntegration(card.integration);
                      setEndpointDraft(card.integration.endpointUrl || '');
                      setSecretDraft('');
                    } else if (card.kind === 'installed_plugin' && card.installedPlugin && (card.installedPlugin.setupRequired || card.installedPlugin.secretEnvVar)) {
                      setConfigPlugin(card.installedPlugin);
                      setPluginEndpointDraft(card.installedPlugin.endpointUrl || '');
                      setPluginSecretDraft('');
                    } else if (card.kind === 'marketplace_item' && card.marketplaceItem && !card.alreadyInstalled && runtime.canGovern) {
                      void handleInstallMarketplaceItem(card.marketplaceItem);
                    }
                  }}
                  style={{
                    cursor:
                      card.kind === 'integration' ||
                      (card.kind === 'installed_plugin' && Boolean(card.installedPlugin?.setupRequired || card.installedPlugin?.secretEnvVar)) ||
                      (card.kind === 'marketplace_item' && !card.alreadyInstalled)
                        ? 'pointer'
                        : 'default',
                  }}
                >
                  <div className="kp-ag-cust-top">
                    <span className="kp-ag-cust-name">{card.name}</span>
                    {card.tag && (
                      <span className={`kp-ag-cust-tag ${card.tag.tone}`}>{card.tag.label}</span>
                    )}
                  </div>
                  <div className="kp-ag-cust-desc" title={card.description}>
                    {card.meta ? `${card.meta} — ${card.description}` : card.description}
                  </div>
                </div>

                <div className="kp-ag-cust-menu-wrap">
                  {card.kind === 'marketplace_item' && card.marketplaceItem && !card.alreadyInstalled && runtime.canGovern ? (
                    <button
                      type="button"
                      className="kp-ag-cust-install-btn"
                      disabled={isBusy}
                      onClick={() => void handleInstallMarketplaceItem(card.marketplaceItem!)}
                    >
                      {isBusy ? 'Installing…' : 'Install'}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="kp-ag-cust-more"
                      aria-label={`Actions for ${card.name}`}
                      aria-expanded={isMenuOpen}
                      disabled={isBusy}
                      onClick={() => setOpenMenuKey((cur) => (cur === card.key ? null : card.key))}
                    >
                      <MoreVertical size={15} aria-hidden="true" />
                    </button>
                  )}

                  {isMenuOpen && (
                    <div className="kp-ag-cust-popover" role="menu">
                      {card.kind === 'integration' && card.integration && (
                        <>
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setOpenMenuKey(null);
                              setConfigIntegration(card.integration!);
                              setEndpointDraft(card.integration!.endpointUrl || '');
                              setSecretDraft('');
                            }}
                          >
                            <KeyRound size={13} aria-hidden="true" />
                            <span>Configure</span>
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              const target = card.integration!;
                              setOpenMenuKey(null);
                              void handleTestIntegration(target);
                            }}
                          >
                            <RefreshCw size={13} aria-hidden="true" />
                            <span>Test Connection</span>
                          </button>
                          {card.integration.status === 'connected' && runtime.canGovern && (
                            <button
                              type="button"
                              role="menuitem"
                              className="danger"
                              onClick={() => {
                                const target = card.integration!;
                                setOpenMenuKey(null);
                                void handleDisconnectIntegration(target);
                              }}
                            >
                              <Power size={13} aria-hidden="true" />
                              <span>Disconnect</span>
                            </button>
                          )}
                        </>
                      )}

                      {card.kind === 'installed_plugin' && card.installedPlugin && (
                        <>
                          {(card.installedPlugin.setupRequired || card.installedPlugin.secretEnvVar || card.installedPlugin.endpointUrl) && (
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => {
                                const target = card.installedPlugin!;
                                setOpenMenuKey(null);
                                setConfigPlugin(target);
                                setPluginEndpointDraft(target.endpointUrl || '');
                                setPluginSecretDraft('');
                              }}
                            >
                              <KeyRound size={13} aria-hidden="true" />
                              <span>Configure</span>
                            </button>
                          )}
                          {runtime.canGovern && (
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => {
                                const target = card.installedPlugin!;
                                setOpenMenuKey(null);
                                void handleTogglePlugin(target);
                              }}
                            >
                              <Power size={13} aria-hidden="true" />
                              <span>{card.installedPlugin.enabled ? 'Disable' : 'Enable'}</span>
                            </button>
                          )}
                          {runtime.canGovern && !card.installedPlugin.builtIn && (
                            <button
                              type="button"
                              role="menuitem"
                              className="danger"
                              onClick={() => {
                                const target = card.installedPlugin!;
                                setOpenMenuKey(null);
                                void handleRemovePlugin(target);
                              }}
                            >
                              <Trash2 size={13} aria-hidden="true" />
                              <span>Uninstall</span>
                            </button>
                          )}
                        </>
                      )}

                      {card.kind === 'marketplace_item' && card.marketplaceItem && (
                        <>
                          <button
                            type="button"
                            role="menuitem"
                            disabled={card.alreadyInstalled || !runtime.canGovern}
                            onClick={() => {
                              const target = card.marketplaceItem!;
                              setOpenMenuKey(null);
                              void handleInstallMarketplaceItem(target);
                            }}
                          >
                            {card.alreadyInstalled ? (
                              <>
                                <Check size={13} aria-hidden="true" />
                                <span>Installed</span>
                              </>
                            ) : (
                              <>
                                <Plus size={13} aria-hidden="true" />
                                <span>Install</span>
                              </>
                            )}
                          </button>
                          {card.marketplaceItem.docsUrl && (
                            <a
                              role="menuitem"
                              href={card.marketplaceItem.docsUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              onClick={() => setOpenMenuKey(null)}
                            >
                              <ExternalLink size={13} aria-hidden="true" />
                              <span>Official Docs</span>
                            </a>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* 3 Antigravity Drill-Down Navigation Rows */}
      <nav className="kp-ag-cust-drill-list" aria-label="Additional customization categories">
        <button
          type="button"
          className="kp-ag-cust-drill-row"
          onClick={() => onChangeSubView('skills_rules')}
        >
          <span className="kp-ag-cust-drill-left">
            <span className="kp-ag-cust-drill-title">Skills &amp; Rules</span>
            <span className="kp-ag-cust-drill-count cc-num">{skillsAndRulesCount}</span>
          </span>
          <ChevronRight size={14} className="kp-ag-cust-drill-arrow" aria-hidden="true" />
        </button>

        <button
          type="button"
          className="kp-ag-cust-drill-row"
          onClick={() => onChangeSubView('custom_agents')}
        >
          <span className="kp-ag-cust-drill-left">
            <span className="kp-ag-cust-drill-title">Custom Agents</span>
            <span className="kp-ag-cust-drill-count cc-num">{customAgentsCount}</span>
          </span>
          <ChevronRight size={14} className="kp-ag-cust-drill-arrow" aria-hidden="true" />
        </button>

        <button
          type="button"
          className="kp-ag-cust-drill-row"
          onClick={() => onChangeSubView('mcp_servers')}
        >
          <span className="kp-ag-cust-drill-left">
            <span className="kp-ag-cust-drill-title">MCP Servers</span>
            <span className="kp-ag-cust-drill-count cc-num">{mcpCount}</span>
          </span>
          <ChevronRight size={14} className="kp-ag-cust-drill-arrow" aria-hidden="true" />
        </button>
      </nav>

      {scope === 'installed' && runtime.canGovern && (
        <div className="kp-ag-cust-foot-row">
          <button
            type="button"
            className="kp-ag-cust-add-btn"
            onClick={() => setShowAddPlugin(true)}
            title="Register custom plugin"
          >
            <Plus size={13} aria-hidden="true" />
            <span>Add Custom Plugin</span>
          </button>
        </div>
      )}

      {/* Configure Plugin SideSheet (AES-256-GCM Vault) */}
      <SideSheet
        open={Boolean(configPlugin)}
        title={configPlugin ? `Configure ${configPlugin.name}` : 'Configure Plugin'}
        subtitle={
          configPlugin?.setupHint ||
          'Credentials are encrypted server-side in Kepler AES-256-GCM vault and synced with companion MCP servers.'
        }
        onClose={() => setConfigPlugin(null)}
      >
        {configPlugin && (
          <form className="cc-stack-md" onSubmit={(e) => void handleSavePluginConfig(e)}>
            <label className="cc-stack-xs" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span className="cc-panel-sub">Endpoint URL (optional)</span>
              <input
                className="cc-input cc-mono"
                placeholder="https://api.service.com"
                value={pluginEndpointDraft}
                onChange={(e) => setPluginEndpointDraft(e.target.value)}
              />
            </label>
            <label className="cc-stack-xs" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span className="cc-panel-sub">
                {configPlugin.secretEnvVar || 'API Token / Secret'}{' '}
                {configPlugin.hasSecret ? '(vaulted — enter new value to rotate)' : ''}
              </span>
              <input
                type="password"
                className="cc-input cc-mono"
                placeholder="Enter secret token..."
                value={pluginSecretDraft}
                onChange={(e) => setPluginSecretDraft(e.target.value)}
                autoFocus
              />
            </label>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginTop: 8 }}>
              <div>
                {configPlugin.hasSecret && runtime.canGovern && (
                  <button
                    type="button"
                    className="cc-btn cc-btn-sm"
                    disabled={savingPluginConfig}
                    onClick={() => void handleClearPluginSecret(configPlugin)}
                  >
                    Clear Secret
                  </button>
                )}
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button type="button" className="cc-btn cc-btn-sm" onClick={() => setConfigPlugin(null)}>
                  Cancel
                </button>
                <button
                  type="submit"
                  className="cc-btn cc-btn-primary cc-btn-sm"
                  disabled={savingPluginConfig || !runtime.canGovern}
                >
                  {savingPluginConfig ? 'Saving…' : 'Save Vault Config'}
                </button>
              </div>
            </div>
          </form>
        )}
      </SideSheet>

      {/* Configure Integration SideSheet */}
      <SideSheet
        open={Boolean(configIntegration)}
        title={configIntegration ? `Configure ${configIntegration.name}` : 'Configure Integration'}
        subtitle="Credentials are encrypted server-side in the AES-256-GCM workspace vault."
        onClose={() => setConfigIntegration(null)}
      >
        {configIntegration && (
          <form className="cc-stack-md" onSubmit={(e) => void handleSaveIntegration(e)}>
            <label className="cc-stack-xs" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span className="cc-panel-sub">Endpoint URL (optional)</span>
              <input
                className="cc-input cc-mono"
                placeholder="https://api.example.com"
                value={endpointDraft}
                onChange={(e) => setEndpointDraft(e.target.value)}
              />
            </label>
            <label className="cc-stack-xs" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span className="cc-panel-sub">
                API Key / Token {configIntegration.hasSecret ? '(already configured — enter new to replace)' : ''}
              </span>
              <input
                type="password"
                className="cc-input cc-mono"
                placeholder="sk-... or ghp_..."
                value={secretDraft}
                onChange={(e) => setSecretDraft(e.target.value)}
                autoFocus
              />
            </label>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 8 }}>
              <button type="button" className="cc-btn cc-btn-sm" onClick={() => setConfigIntegration(null)}>
                Cancel
              </button>
              <button
                type="submit"
                className="cc-btn cc-btn-primary cc-btn-sm"
                disabled={savingIntegration || !runtime.canGovern}
              >
                {savingIntegration ? 'Saving…' : 'Save Configuration'}
              </button>
            </div>
          </form>
        )}
      </SideSheet>

      {/* Register Custom Plugin SideSheet */}
      <SideSheet
        open={showAddPlugin && runtime.canGovern}
        title="Register Custom Plugin"
        subtitle="Add an internal workspace tool or IDE extension to your installed customizations."
        onClose={() => setShowAddPlugin(false)}
      >
        <form className="cc-stack-md" onSubmit={(e) => void handleCreateCustomPlugin(e)}>
          <input
            aria-label="Plugin name"
            className="cc-input"
            placeholder="Plugin name (e.g. Drizzle Schema Audit)"
            value={pluginName}
            onChange={(e) => setPluginName(e.target.value)}
            required
            autoFocus
          />
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            <input
              aria-label="Plugin publisher"
              className="cc-input"
              placeholder="Publisher"
              value={pluginPublisher}
              onChange={(e) => setPluginPublisher(e.target.value)}
            />
            <select
              aria-label="Plugin category"
              className="cc-select"
              value={pluginCategory}
              onChange={(e) => setPluginCategory(e.target.value as InstalledPlugin['category'])}
            >
              <option value="orchestration">Orchestration</option>
              <option value="cloud">Cloud</option>
              <option value="design">Design</option>
              <option value="ai">AI</option>
              <option value="docs">Docs</option>
              <option value="devops">DevOps</option>
              <option value="language">Language</option>
              <option value="testing">Testing</option>
              <option value="lint">Lint &amp; Quality</option>
              <option value="security">Security</option>
              <option value="database">Database</option>
              <option value="api">API</option>
              <option value="git">Git</option>
            </select>
          </div>
          <input
            aria-label="Plugin capabilities"
            className="cc-input cc-mono"
            placeholder="Capabilities (comma separated)"
            value={pluginCaps}
            onChange={(e) => setPluginCaps(e.target.value)}
          />
          <textarea
            aria-label="Plugin description"
            className="cc-textarea"
            rows={3}
            placeholder="Short 1-line summary of what this plugin does..."
            value={pluginDesc}
            onChange={(e) => setPluginDesc(e.target.value)}
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button type="button" className="cc-btn cc-btn-sm" onClick={() => setShowAddPlugin(false)}>
              Cancel
            </button>
            <button type="submit" className="cc-btn cc-btn-primary cc-btn-sm" disabled={creatingPlugin}>
              {creatingPlugin ? 'Installing…' : 'Install Plugin'}
            </button>
          </div>
        </form>
      </SideSheet>
    </div>
  );
}
