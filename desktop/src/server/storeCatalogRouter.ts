import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { GoogleGenAI } from '@google/genai';
import { Router, type NextFunction, type Response } from 'express';
import type { AgentSkill, MemoryEntry, Permission, Repository } from '../shared/commandCenter';
import {
  CURATED_MCP_CATALOG,
  CURATED_OFFICIAL_SKILLS_CATALOG,
  CURATED_PLUGIN_CATALOG,
  dedupeNewInsightsForMemory,
  mapInsightCategoryToMemoryType,
  type InstalledMcpServer,
  type InstalledPlugin,
  type JsonHookEvent,
  type KeplerJsonHook,
  type OfficialMarketSource,
  type PluginCategory,
  type RepoStudyInsightRecord,
  type RepoStudyReportRecord,
} from '../shared/storeCatalog';
import { studyCodebaseDirectory } from './brain/repoStudyEngine';
import { cloneRepositoryIntoWorkspace, getDefaultClonesRoot } from './execution/worktreeManager';
import {
  fetchOfficialMcpRegistry,
  fetchOpenVsxRegistry,
  fetchTrustedRawSkillMarkdown,
  isTrustedRawSkillUrl,
  searchUnifiedOfficialMarketplace,
} from './integrations/marketplaceRegistries';
import { probeMcpServer } from './integrations/mcp';
import { getMcpStdioPoolStats, probeMcpStdioServer } from './integrations/mcpStdio';
import { type AuthedRequest as AuthedReq, nowIso, str, strArr } from './routerHelpers';
import { hasPermission, redactSecrets, validateExternalUrl } from './security';
import type { CommandCenterStore } from './store';

export interface StoreCatalogRouterDeps {
  store: CommandCenterStore;
  requirePerm: (perm: Permission, resourceType: string) => (req: AuthedReq, res: Response, next: NextFunction) => void;
  allowHostWorkspace: boolean;
}

const DEFAULT_STUDY_GEMINI_MODEL = 'gemini-4-hydrogen';

function slugify(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

async function runDeepGeminiStudy(
  repoLabel: string,
  languages: Record<string, number>,
  stackSignals: string[],
  deterministicInsights: RepoStudyInsightRecord[],
): Promise<{ aiSummary?: string; extraInsights: RepoStudyInsightRecord[] }> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return { extraInsights: [] };
  try {
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    const prompt = [
      `You are a Principal Software Architect analyzing repository "${repoLabel}".`,
      `Detected languages (file counts): ${JSON.stringify(languages)}`,
      `Detected stack signals: ${stackSignals.join(', ') || 'none'}`,
      `Existing deterministic findings:`,
      ...deterministicInsights.map((i) => `- [${i.category}] ${i.title}: ${i.detail}`),
      ``,
      `Return strictly valid JSON with shape:`,
      `{`,
      `  "summary": "2-sentence crisp architectural assessment for developers",`,
      `  "insights": [`,
      `    { "category": "best_practice" | "architecture" | "lesson" | "security", "title": "concise rule title", "detail": "actionable engineering rule or lesson learned" }`,
      `  ]`,
      `}`,
      `Provide 3 high-signal, non-redundant developer best practices or lessons tailored to this stack.`,
    ].join('\n');

    const resp = await ai.models.generateContent({
      model: DEFAULT_STUDY_GEMINI_MODEL,
      contents: prompt,
      config: { responseMimeType: 'application/json' },
    });

    const raw = (resp.text ?? '').trim();
    if (!raw) return { extraInsights: [] };
    const parsed = JSON.parse(raw) as {
      summary?: string;
      insights?: Array<{ category?: string; title?: string; detail?: string }>;
    };

    const extraInsights: RepoStudyInsightRecord[] = [];
    if (Array.isArray(parsed.insights)) {
      for (const item of parsed.insights.slice(0, 5)) {
        const title = str(item.title, 160);
        const detail = str(item.detail, 900);
        if (title.length < 4 || detail.length < 8) continue;
        const cat =
          item.category === 'best_practice' ||
          item.category === 'architecture' ||
          item.category === 'lesson' ||
          item.category === 'security'
            ? item.category
            : 'best_practice';
        extraInsights.push({
          id: `ins-${randomUUID().slice(0, 8)}`,
          category: cat,
          title,
          detail,
          evidencePaths: [],
          confidence: 0.85,
        });
      }
    }
    return {
      aiSummary: str(parsed.summary, 600) || undefined,
      extraInsights,
    };
  } catch {
    return { extraInsights: [] };
  }
}

export function createStoreCatalogRouter(deps: StoreCatalogRouterDeps): Router {
  const { store, requirePerm, allowHostWorkspace } = deps;
  const router = Router();
  const requireRead = requirePerm('read', 'store');
  const requireWrite = requirePerm('docs:write', 'store');

  // ===========================================================================
  // 1. IDE Store — Installed MCP Servers (Curated, Registry & Custom)
  // ===========================================================================

  const toPublicMcp = (server: InstalledMcpServer): InstalledMcpServer => ({
    ...server,
    hasSecret: store.hasMcpServerSecret(server.id),
  });

  router.get('/store/mcp', requireRead, (_req, res) => {
    const servers = store.getState().installedMcpServers.map(toPublicMcp);
    res.json({
      servers,
      curatedCatalog: CURATED_MCP_CATALOG,
      stdioPool: getMcpStdioPoolStats(),
    });
  });

  router.get('/store/mcp/pool', requireRead, (_req, res) => {
    res.json(getMcpStdioPoolStats());
  });

  /**
   * A stdio server is a command this host runs on probe and on tool calls, and `node` or `python3`
   * make it any code at all. Choosing one needs more than `docs:write`; the catalog's own commands
   * stay installable.
   */
  const mayChooseCommand = (req: AuthedReq, res: Response): boolean => {
    const user = req.autcirUser!;
    if (hasPermission(user.role, 'integrations:write')) return true;
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'store:mcp_command',
      resourceType: 'mcp_server',
      resourceId: str(req.params.id, 80) || '*',
      outcome: 'denied',
      details: `Role "${user.role}" cannot set the command of an MCP server`,
    });
    res.status(403).json({ error: 'Insufficient role permissions (integrations:write required)' });
    return false;
  };

  router.post('/store/mcp', requireWrite, (req: AuthedReq, res) => {
    const user = req.autcirUser!;
    const state = store.getState();
    const curatedSlug = str(req.body?.curatedSlug, 80);
    const curated = curatedSlug ? CURATED_MCP_CATALOG.find((c) => c.slug === curatedSlug) : undefined;

    const name = str(req.body?.name, 120) || curated?.name || '';
    const slug = slugify(str(req.body?.slug, 80) || curated?.slug || name);
    const description = str(req.body?.description, 600) || curated?.description || 'Model Context Protocol tool server';
    const transport: 'http' | 'stdio' =
      req.body?.transport === 'stdio' || req.body?.transport === 'http'
        ? req.body.transport
        : curated?.transport ?? (req.body?.endpointUrl ? 'http' : 'stdio');
    const endpointUrl = str(req.body?.endpointUrl, 320) || curated?.defaultEndpointUrl || undefined;
    const command = str(req.body?.command, 320) || curated?.defaultCommand || undefined;
    if (command !== curated?.defaultCommand && !mayChooseCommand(req, res)) return;
    const categoryRaw = str(req.body?.category, 32) || curated?.category || 'code';
    const category: InstalledMcpServer['category'] =
      categoryRaw === 'code' ||
      categoryRaw === 'data' ||
      categoryRaw === 'browser' ||
      categoryRaw === 'ops' ||
      categoryRaw === 'docs' ||
      categoryRaw === 'memory'
        ? categoryRaw
        : 'code';
    const tools = strArr(req.body?.tools, 30, 80);
    const finalTools = tools.length > 0 ? tools : [...(curated?.tools ?? [])];

    if (name.length < 2 || !slug) {
      res.status(400).json({ error: 'MCP server name is required' });
      return;
    }

    if (transport === 'http' && endpointUrl) {
      const check = validateExternalUrl(endpointUrl, {
        allowPrivate: process.env.AUTCIR_ALLOW_PRIVATE_URLS === 'true',
      });
      if (!check.ok) {
        res.status(400).json({ error: `Invalid MCP endpoint URL: ${check.error}` });
        return;
      }
    }

    const existing = state.installedMcpServers.find((s) => s.slug === slug);
    const ts = nowIso();
    if (existing) {
      existing.enabled = true;
      existing.endpointUrl = endpointUrl ?? existing.endpointUrl;
      existing.command = command ?? existing.command;
      if (finalTools.length > 0) existing.tools = finalTools;
      existing.updatedAt = ts;
      store.save();
      res.json({ server: existing, alreadyInstalled: true });
      return;
    }

    const server: InstalledMcpServer = {
      id: `mcp-${randomUUID().slice(0, 8)}`,
      slug,
      name,
      description,
      transport,
      endpointUrl,
      command,
      category,
      tools: finalTools,
      enabled: true,
      status: transport === 'stdio' ? 'connected' : 'installed',
      source: curated ? 'curated' : req.body?.source === 'registry' ? 'registry' : 'custom',
      installedAt: ts,
      updatedAt: ts,
    };

    state.installedMcpServers.unshift(server);
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'store:mcp_install',
      resourceType: 'mcp_server',
      resourceId: server.id,
      outcome: 'success',
      details: `Installed MCP server "${server.name}" (${server.transport})`,
    });
    res.status(201).json({ server });
  });

  router.patch('/store/mcp/:id', requireWrite, (req: AuthedReq, res) => {
    const user = req.autcirUser!;
    const id = str(req.params.id, 80);
    const server = store.getState().installedMcpServers.find((s) => s.id === id);
    if (!server) {
      res.status(404).json({ error: 'MCP server not found' });
      return;
    }
    const nextCommand =
      typeof req.body?.command === 'string' ? str(req.body.command, 320) || undefined : server.command;
    if (nextCommand !== server.command && !mayChooseCommand(req, res)) return;
    if (typeof req.body?.enabled === 'boolean') {
      server.enabled = req.body.enabled;
    }
    if (typeof req.body?.endpointUrl === 'string') {
      const nextUrl = str(req.body.endpointUrl, 320);
      if (nextUrl) {
        const check = validateExternalUrl(nextUrl, {
          allowPrivate: process.env.AUTCIR_ALLOW_PRIVATE_URLS === 'true',
        });
        if (!check.ok) {
          res.status(400).json({ error: `Invalid MCP endpoint URL: ${check.error}` });
          return;
        }
        server.endpointUrl = nextUrl;
      } else {
        server.endpointUrl = undefined;
      }
    }
    server.command = nextCommand;
    if (Array.isArray(req.body?.tools)) {
      server.tools = strArr(req.body.tools, 30, 80);
    }
    server.updatedAt = nowIso();
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'store:mcp_update',
      resourceType: 'mcp_server',
      resourceId: server.id,
      outcome: 'success',
      details: `Updated MCP server "${server.name}" (enabled=${server.enabled})`,
    });
    res.json({ server });
  });

  router.put('/store/mcp/:id/secret', requireWrite, (req: AuthedReq, res) => {
    const user = req.autcirUser!;
    const id = str(req.params.id, 80);
    const server = store.getState().installedMcpServers.find((s) => s.id === id);
    if (!server) {
      res.status(404).json({ error: 'MCP server not found' });
      return;
    }
    const secret = typeof req.body?.secret === 'string' ? req.body.secret.trim() : '';
    const envVarRaw = str(req.body?.secretEnvVar, 64);
    if (envVarRaw && !/^[A-Z][A-Z0-9_]{1,63}$/.test(envVarRaw)) {
      res.status(400).json({ error: 'secretEnvVar must be an uppercase environment variable name (e.g. GITHUB_TOKEN).' });
      return;
    }
    if (!secret || secret.length < 4 || secret.length > 4096) {
      res.status(400).json({ error: 'A valid secret token (4–4096 chars) is required.' });
      return;
    }
    if (envVarRaw) {
      server.secretEnvVar = envVarRaw;
    }
    store.setMcpServerSecret(server.id, secret);
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'store:mcp_secret_set',
      resourceType: 'mcp_server',
      resourceId: server.id,
      outcome: 'success',
      details: `Stored encrypted vault credential for MCP server "${server.name}"${server.secretEnvVar ? ` (env=${server.secretEnvVar})` : ''}`,
    });
    res.json({ ok: true, server: toPublicMcp(server) });
  });

  router.delete('/store/mcp/:id/secret', requireWrite, (req: AuthedReq, res) => {
    const user = req.autcirUser!;
    const id = str(req.params.id, 80);
    const server = store.getState().installedMcpServers.find((s) => s.id === id);
    if (!server) {
      res.status(404).json({ error: 'MCP server not found' });
      return;
    }
    store.setMcpServerSecret(server.id, null);
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'store:mcp_secret_clear',
      resourceType: 'mcp_server',
      resourceId: server.id,
      outcome: 'success',
      details: `Cleared encrypted vault credential for MCP server "${server.name}"`,
    });
    res.json({ ok: true, server: toPublicMcp(server) });
  });

  router.post('/store/mcp/:id/probe', requireWrite, async (req: AuthedReq, res) => {
    const id = str(req.params.id, 80);
    const server = store.getState().installedMcpServers.find((s) => s.id === id);
    if (!server) {
      res.status(404).json({ error: 'MCP server not found' });
      return;
    }
    const ts = nowIso();
    server.lastTestedAt = ts;
    const secret = store.getMcpServerSecret(server.id);
    if (server.transport === 'http' && server.endpointUrl) {
      const probe = await probeMcpServer(server.endpointUrl, secret);
      if (probe.ok) {
        server.status = 'connected';
        server.lastError = undefined;
        if (probe.tools && probe.tools.length > 0) {
          server.tools = probe.tools.slice(0, 30);
        }
      } else {
        server.status = 'error';
        server.lastError = redactSecrets(probe.error || 'MCP endpoint probe failed');
      }
      server.updatedAt = ts;
      store.save();
      res.json({ ok: probe.ok, server: toPublicMcp(server), latencyMs: probe.latencyMs });
      return;
    }

    if (server.transport === 'stdio' && server.command) {
      const stdioProbe = await probeMcpStdioServer(server.command, {
        secret,
        secretEnvVar: server.secretEnvVar,
        timeoutMs: 8_000,
      });
      if (stdioProbe.ok) {
        server.status = 'connected';
        server.lastError = undefined;
        if (stdioProbe.tools.length > 0) {
          server.tools = stdioProbe.tools.slice(0, 30);
        }
      } else {
        server.status = 'error';
        server.lastError = redactSecrets(stdioProbe.error || 'MCP stdio probe failed');
      }
      server.updatedAt = ts;
      store.save();
      res.json({ ok: stdioProbe.ok, server: toPublicMcp(server), latencyMs: stdioProbe.latencyMs });
      return;
    }

    server.status = 'error';
    server.lastError = 'No MCP endpoint URL or stdio command configured';
    server.updatedAt = ts;
    store.save();
    res.json({ ok: false, server: toPublicMcp(server) });
  });

  router.delete('/store/mcp/:id', requireWrite, (req: AuthedReq, res) => {
    const user = req.autcirUser!;
    const id = str(req.params.id, 80);
    const state = store.getState();
    const idx = state.installedMcpServers.findIndex((s) => s.id === id);
    if (idx === -1) {
      res.status(404).json({ error: 'MCP server not found' });
      return;
    }
    const [removed] = state.installedMcpServers.splice(idx, 1);
    delete state.sealedMcpSecrets[removed.id];
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'store:mcp_uninstall',
      resourceType: 'mcp_server',
      resourceId: removed.id,
      outcome: 'success',
      details: `Removed MCP server "${removed.name}"`,
    });
    res.json({ ok: true });
  });

  // ===========================================================================
  // 2. IDE Store — Installed Plugins & Extensions (Antigravity, Claude, OpenAI, Google, OpenVSX)
  // ===========================================================================

  const VALID_PLUGIN_CATEGORIES = new Set<PluginCategory>([
    'language',
    'lint',
    'testing',
    'git',
    'security',
    'database',
    'api',
    'devops',
    'orchestration',
    'cloud',
    'design',
    'ai',
    'docs',
  ]);

  const toPublicPlugin = (plugin: InstalledPlugin): InstalledPlugin => {
    const hasSecret = store.hasPluginSecret(plugin.id);
    return {
      ...plugin,
      hasSecret,
      configured: plugin.setupRequired ? hasSecret || Boolean(plugin.endpointUrl) : true,
    };
  };

  router.get('/store/plugins', requireRead, (_req, res) => {
    const plugins = store.getState().installedPlugins.map(toPublicPlugin);
    res.json({
      plugins,
      curatedCatalog: CURATED_PLUGIN_CATALOG,
    });
  });

  router.post('/store/plugins', requireWrite, (req: AuthedReq, res) => {
    const user = req.autcirUser!;
    const state = store.getState();
    const curatedSlug = str(req.body?.curatedSlug, 80);
    const curated = curatedSlug ? CURATED_PLUGIN_CATALOG.find((c) => c.slug === curatedSlug) : undefined;

    const name = str(req.body?.name, 120) || curated?.name || '';
    const slug = slugify(str(req.body?.slug, 80) || curated?.slug || name);
    const publisher = str(req.body?.publisher, 80) || curated?.publisher || 'community';
    const version = str(req.body?.version, 32) || curated?.version || '1.0.0';
    const description = str(req.body?.description, 600) || curated?.description || 'Developer IDE extension plugin';
    const categoryRaw = (str(req.body?.category, 32) || curated?.category || 'language') as PluginCategory;
    const category: PluginCategory = VALID_PLUGIN_CATEGORIES.has(categoryRaw) ? categoryRaw : 'language';
    const caps = strArr(req.body?.capabilities, 20, 64);
    const finalCaps = caps.length > 0 ? caps : [...(curated?.capabilities ?? ['workspace_assist'])];

    if (name.length < 2 || !slug) {
      res.status(400).json({ error: 'Plugin name is required' });
      return;
    }

    const existing = state.installedPlugins.find((p) => p.slug === slug);
    const ts = nowIso();
    if (existing) {
      existing.enabled = true;
      existing.version = version;
      existing.updatedAt = ts;
      store.save();
      res.json({ plugin: toPublicPlugin(existing), alreadyInstalled: true });
      return;
    }

    const rawSource = str(req.body?.source, 32);
    const source: InstalledPlugin['source'] =
      rawSource === 'open_vsx' ||
      rawSource === 'antigravity' ||
      rawSource === 'anthropic' ||
      rawSource === 'openai' ||
      rawSource === 'google' ||
      rawSource === 'mcp_market'
        ? rawSource
        : curated
          ? curated.ecosystem === 'anthropic'
            ? 'anthropic'
            : curated.ecosystem === 'openai'
              ? 'openai'
              : curated.ecosystem === 'google_cloud'
                ? 'google'
                : curated.ecosystem === 'mcp_market'
                  ? 'mcp_market'
                  : 'antigravity'
          : 'custom';

    const plugin: InstalledPlugin = {
      id: `plg-${randomUUID().slice(0, 8)}`,
      slug,
      name,
      publisher,
      version,
      description,
      category,
      ecosystem: curated?.ecosystem,
      builtIn: curated?.builtIn,
      setupRequired: curated?.setupRequired,
      companionMcpSlug: curated?.companionMcpSlug,
      secretEnvVar: curated?.secretEnvVar,
      setupHint: curated?.setupHint,
      docsUrl: str(req.body?.docsUrl, 320) || curated?.docsUrl,
      configured: curated?.setupRequired ? false : true,
      hasSecret: false,
      capabilities: finalCaps,
      enabled: true,
      source,
      installedAt: ts,
      updatedAt: ts,
    };

    state.installedPlugins.unshift(plugin);

    // Auto-install companion MCP server if declared in catalog and not yet present
    if (plugin.companionMcpSlug) {
      const mcpDef = CURATED_MCP_CATALOG.find((m) => m.slug === plugin.companionMcpSlug);
      if (mcpDef && !state.installedMcpServers.some((m) => m.slug === mcpDef.slug)) {
        state.installedMcpServers.unshift({
          id: `mcp-${randomUUID().slice(0, 8)}`,
          slug: mcpDef.slug,
          name: mcpDef.name,
          description: mcpDef.description,
          transport: mcpDef.transport,
          endpointUrl: mcpDef.defaultEndpointUrl,
          command: mcpDef.defaultCommand,
          category: mcpDef.category,
          tools: [...mcpDef.tools],
          enabled: true,
          status: 'installed',
          source: 'curated',
          secretEnvVar: mcpDef.secretEnvVar,
          mcpAppSpec: mcpDef.mcpAppSpec,
          installedAt: ts,
          updatedAt: ts,
        });
      }
    }

    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'store:plugin_install',
      resourceType: 'plugin',
      resourceId: plugin.id,
      outcome: 'success',
      details: `Installed IDE plugin "${plugin.name}" (${plugin.publisher}@${plugin.version})`,
    });
    res.status(201).json({ plugin: toPublicPlugin(plugin) });
  });

  router.patch('/store/plugins/:id', requireWrite, (req: AuthedReq, res) => {
    const user = req.autcirUser!;
    const id = str(req.params.id, 80);
    const plugin = store.getState().installedPlugins.find((p) => p.id === id);
    if (!plugin) {
      res.status(404).json({ error: 'Plugin not found' });
      return;
    }
    if (typeof req.body?.enabled === 'boolean') {
      plugin.enabled = req.body.enabled;
    }
    if (typeof req.body?.endpointUrl === 'string') {
      const nextUrl = str(req.body.endpointUrl, 320);
      if (nextUrl) {
        const check = validateExternalUrl(nextUrl, {
          allowPrivate: process.env.AUTCIR_ALLOW_PRIVATE_URLS === 'true',
        });
        if (!check.ok) {
          res.status(400).json({ error: `Invalid plugin endpoint URL: ${check.error}` });
          return;
        }
        plugin.endpointUrl = nextUrl;
      } else {
        plugin.endpointUrl = undefined;
      }
      if (plugin.companionMcpSlug) {
        const companion = store.getState().installedMcpServers.find((m) => m.slug === plugin.companionMcpSlug);
        if (companion && companion.transport === 'http') {
          companion.endpointUrl = plugin.endpointUrl;
          companion.updatedAt = nowIso();
        }
      }
    }
    plugin.configured = plugin.setupRequired
      ? store.hasPluginSecret(plugin.id) || Boolean(plugin.endpointUrl)
      : true;
    plugin.updatedAt = nowIso();
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'store:plugin_update',
      resourceType: 'plugin',
      resourceId: plugin.id,
      outcome: 'success',
      details: `Updated IDE plugin "${plugin.name}" (enabled=${plugin.enabled})`,
    });
    res.json({ plugin: toPublicPlugin(plugin) });
  });

  router.put('/store/plugins/:id/secret', requireWrite, (req: AuthedReq, res) => {
    const user = req.autcirUser!;
    const id = str(req.params.id, 80);
    const plugin = store.getState().installedPlugins.find((p) => p.id === id);
    if (!plugin) {
      res.status(404).json({ error: 'Plugin not found' });
      return;
    }
    const secret = typeof req.body?.secret === 'string' ? req.body.secret.trim() : '';
    const envVarRaw = str(req.body?.secretEnvVar, 64);
    if (envVarRaw && !/^[A-Z][A-Z0-9_]{1,63}$/.test(envVarRaw)) {
      res.status(400).json({ error: 'secretEnvVar must be an uppercase environment variable name.' });
      return;
    }
    if (!secret || secret.length < 4 || secret.length > 4096) {
      res.status(400).json({ error: 'A valid secret token (4–4096 chars) is required.' });
      return;
    }
    if (envVarRaw) plugin.secretEnvVar = envVarRaw;
    store.setPluginSecret(plugin.id, secret);
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'store:plugin_secret_set',
      resourceType: 'plugin',
      resourceId: plugin.id,
      outcome: 'success',
      details: `Stored encrypted AES-256-GCM credential for plugin "${plugin.name}"`,
    });
    res.json({ ok: true, plugin: toPublicPlugin(plugin) });
  });

  router.delete('/store/plugins/:id/secret', requireWrite, (req: AuthedReq, res) => {
    const user = req.autcirUser!;
    const id = str(req.params.id, 80);
    const plugin = store.getState().installedPlugins.find((p) => p.id === id);
    if (!plugin) {
      res.status(404).json({ error: 'Plugin not found' });
      return;
    }
    store.setPluginSecret(plugin.id, null);
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'store:plugin_secret_clear',
      resourceType: 'plugin',
      resourceId: plugin.id,
      outcome: 'success',
      details: `Cleared encrypted credential for plugin "${plugin.name}"`,
    });
    res.json({ ok: true, plugin: toPublicPlugin(plugin) });
  });

  router.delete('/store/plugins/:id', requireWrite, (req: AuthedReq, res) => {
    const user = req.autcirUser!;
    const id = str(req.params.id, 80);
    const state = store.getState();
    const idx = state.installedPlugins.findIndex((p) => p.id === id);
    if (idx === -1) {
      res.status(404).json({ error: 'Plugin not found' });
      return;
    }
    const [removed] = state.installedPlugins.splice(idx, 1);
    delete state.sealedPluginSecrets[removed.id];
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'store:plugin_uninstall',
      resourceType: 'plugin',
      resourceId: removed.id,
      outcome: 'success',
      details: `Removed IDE plugin "${removed.name}"`,
    });
    res.json({ ok: true });
  });

  // ===========================================================================
  // 2b. Unified Official Marketplaces (Antigravity, MCP Market, Claude, OpenAI, Google, Skills, OpenVSX)
  // ===========================================================================

  const VALID_MARKET_SOURCES = new Set<OfficialMarketSource>([
    'all',
    'antigravity',
    'mcp_market',
    'anthropic',
    'openai',
    'google',
    'skills_market',
    'open_vsx',
  ]);

  router.get('/store/marketplace/search', requireRead, async (req, res) => {
    const rawSource = str(req.query.source, 32) as OfficialMarketSource;
    const source: OfficialMarketSource = VALID_MARKET_SOURCES.has(rawSource) ? rawSource : 'all';
    const query = str(req.query.q, 120);
    const live = req.query.live !== 'false';
    const result = await searchUnifiedOfficialMarketplace({ source, query, live });
    res.json(result);
  });

  router.post('/store/marketplace/install-skill', requireWrite, async (req: AuthedReq, res) => {
    const user = req.autcirUser!;
    const state = store.getState();
    const rawSlug = str(req.body?.slug, 80);
    const curated = rawSlug ? CURATED_OFFICIAL_SKILLS_CATALOG.find((s) => s.slug === rawSlug) : undefined;
    const rawSkillUrl = str(req.body?.rawSkillUrl, 360) || curated?.rawUrl || '';

    const name = str(req.body?.name, 140) || curated?.name || '';
    const slug = slugify(rawSlug || curated?.slug || name);
    const description = str(req.body?.description, 600) || curated?.description || 'Official marketplace SKILL.md module';
    const tags = strArr(req.body?.tags, 12, 32);
    const finalTags = tags.length > 0 ? tags : [...(curated?.tags ?? ['marketplace'])];

    if (name.length < 2 || !slug) {
      res.status(400).json({ error: 'Skill name and slug are required' });
      return;
    }

    let markdownBody = str(req.body?.markdownBody, 24000) || curated?.markdownBody || '';
    let fetchedLive = false;
    if (rawSkillUrl) {
      if (!isTrustedRawSkillUrl(rawSkillUrl)) {
        res.status(400).json({ error: 'Untrusted SKILL.md origin. Only official Anthropic, OpenAI, Google, and MCP GitHub repositories are permitted.' });
        return;
      }
      const liveMd = await fetchTrustedRawSkillMarkdown(rawSkillUrl);
      if (liveMd) {
        markdownBody = liveMd;
        fetchedLive = true;
      }
    }
    if (!markdownBody.trim()) {
      markdownBody = `# ${name}\n\n${description}\n`;
    }

    const ts = nowIso();
    const existing = state.agentSkills.find((s) => s.slug === slug);
    if (existing) {
      existing.markdownBody = markdownBody;
      existing.description = description;
      existing.trustStatus = 'approved';
      existing.updatedAt = ts;
      store.save();
      res.json({ skill: existing, fetchedLive, alreadyInstalled: true });
      return;
    }

    const skill: AgentSkill = {
      id: `sk-${randomUUID().slice(0, 8)}`,
      slug,
      name,
      version: '1.0.0',
      owner: str(req.body?.publisher, 80) || curated?.publisher || user.email,
      category: finalTags[0] || 'marketplace',
      description,
      compatibility: ['kepler', 'antigravity', 'claude-code', 'codex'],
      sources: rawSkillUrl ? [rawSkillUrl] : curated?.docsUrl ? [curated.docsUrl] : undefined,
      allowedTools: [],
      verificationCriteria: ['Verified from official marketplace catalog'],
      markdownBody,
      sourceType: rawSkillUrl ? 'github' : 'local_skill_md',
      trustStatus: 'approved',
      injectionScan: {
        safe: true,
        riskScore: 0,
        findings: [],
        scannedAt: ts,
      },
      createdAt: ts,
      updatedAt: ts,
    };

    state.agentSkills.unshift(skill);
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'store:skill_install',
      resourceType: 'agent_skill',
      resourceId: skill.id,
      outcome: 'success',
      details: `Installed marketplace SKILL.md "${skill.name}" (liveFetch=${fetchedLive})`,
    });
    res.status(201).json({ skill, fetchedLive });
  });

  // Web-mode parity proxies for Electron desktop registry endpoints
  router.get('/desktop/tools/mcp-registry', requireRead, async (req, res) => {
    const q = str(req.query.q, 120);
    const items = await fetchOfficialMcpRegistry(q, 24);
    res.json({
      servers: items.map((i) => ({
        name: `${i.publisher}/${i.name}`,
        description: i.description,
        version: i.version,
        transport: i.transport,
        command: i.command,
        endpointUrl: i.endpointUrl,
      })),
    });
  });

  router.get('/desktop/tools/open-vsx', requireRead, async (req, res) => {
    const q = str(req.query.q, 120) || 'typescript';
    const items = await fetchOpenVsxRegistry(q, 18);
    res.json({
      extensions: items.map((i) => ({
        namespace: i.publisher,
        name: i.slug,
        displayName: i.name,
        version: i.version,
        description: i.description,
        url: i.docsUrl,
      })),
    });
  });

  // ===========================================================================
  // 2c. Open-Standard JSON Lifecycle Hooks (pre_tool_use, post_tool_use, on_swarm_complete, on_browser_verify)
  // ===========================================================================

  const VALID_HOOK_EVENTS = new Set<JsonHookEvent>([
    'pre_tool_use',
    'post_tool_use',
    'on_swarm_complete',
    'on_browser_verify',
  ]);

  router.get('/store/hooks', requireRead, (_req, res) => {
    res.json({ hooks: store.getState().jsonHooks });
  });

  router.post('/store/hooks', requirePerm('governance:write', 'json_hook'), (req: AuthedReq, res) => {
    const user = req.autcirUser!;
    const name = str(req.body?.name, 120);
    const description = str(req.body?.description, 400) || undefined;
    const eventRaw = str(req.body?.event, 40) as JsonHookEvent;
    const event: JsonHookEvent = VALID_HOOK_EVENTS.has(eventRaw) ? eventRaw : 'post_tool_use';
    const matcher = str(req.body?.matcher, 160) || '*';
    const actionRaw = str(req.body?.actionType, 32);
    const actionType: KeplerJsonHook['actionType'] =
      actionRaw === 'webhook_post' || actionRaw === 'inject_note' ? actionRaw : 'append_audit';
    const targetUrl = str(req.body?.targetUrl, 320) || undefined;
    const note = str(req.body?.note, 400) || undefined;

    if (name.length < 2) {
      res.status(400).json({ error: 'Hook name is required (at least 2 characters).' });
      return;
    }
    if (actionType === 'webhook_post') {
      if (!targetUrl) {
        res.status(400).json({ error: 'Webhook targetUrl is required for webhook_post hooks.' });
        return;
      }
      const check = validateExternalUrl(targetUrl, {
        allowPrivate: process.env.AUTCIR_ALLOW_PRIVATE_URLS === 'true',
      });
      if (!check.ok) {
        res.status(400).json({ error: `Invalid webhook URL: ${check.error}` });
        return;
      }
    }

    const ts = nowIso();
    const hook: KeplerJsonHook = {
      id: `hook-${randomUUID().slice(0, 8)}`,
      name,
      description,
      event,
      matcher,
      actionType,
      targetUrl: actionType === 'webhook_post' ? targetUrl : undefined,
      note,
      enabled: req.body?.enabled !== false,
      triggerCount: 0,
      createdAt: ts,
      updatedAt: ts,
    };
    store.getState().jsonHooks.unshift(hook);
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'store:hook_create',
      resourceType: 'json_hook',
      resourceId: hook.id,
      outcome: 'success',
      details: `Created JSON hook "${hook.name}" (${hook.event} -> ${hook.actionType})`,
    });
    res.status(201).json({ hook });
  });

  router.patch('/store/hooks/:id', requirePerm('governance:write', 'json_hook'), (req: AuthedReq, res) => {
    const user = req.autcirUser!;
    const id = str(req.params.id, 80);
    const hook = store.getState().jsonHooks.find((h) => h.id === id);
    if (!hook) {
      res.status(404).json({ error: 'JSON hook not found' });
      return;
    }
    if (typeof req.body?.enabled === 'boolean') hook.enabled = req.body.enabled;
    if (typeof req.body?.matcher === 'string' && req.body.matcher.trim()) hook.matcher = str(req.body.matcher, 160);
    if (typeof req.body?.note === 'string') hook.note = str(req.body.note, 400) || undefined;
    if (typeof req.body?.targetUrl === 'string') {
      const nextUrl = str(req.body.targetUrl, 320);
      if (nextUrl) {
        const check = validateExternalUrl(nextUrl, {
          allowPrivate: process.env.AUTCIR_ALLOW_PRIVATE_URLS === 'true',
        });
        if (!check.ok) {
          res.status(400).json({ error: `Invalid webhook URL: ${check.error}` });
          return;
        }
        hook.targetUrl = nextUrl;
      } else {
        hook.targetUrl = undefined;
      }
    }
    hook.updatedAt = nowIso();
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'store:hook_update',
      resourceType: 'json_hook',
      resourceId: hook.id,
      outcome: 'success',
      details: `Updated JSON hook "${hook.name}" (enabled=${hook.enabled})`,
    });
    res.json({ hook });
  });

  router.delete('/store/hooks/:id', requirePerm('governance:write', 'json_hook'), (req: AuthedReq, res) => {
    const user = req.autcirUser!;
    const id = str(req.params.id, 80);
    const state = store.getState();
    const idx = state.jsonHooks.findIndex((h) => h.id === id);
    if (idx === -1) {
      res.status(404).json({ error: 'JSON hook not found' });
      return;
    }
    const [removed] = state.jsonHooks.splice(idx, 1);
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'store:hook_delete',
      resourceType: 'json_hook',
      resourceId: removed.id,
      outcome: 'success',
      details: `Deleted JSON hook "${removed.name}"`,
    });
    res.json({ ok: true });
  });

  // ===========================================================================
  // 3. Codebase & Repository Study Engine -> Best Practices & Lessons Learned
  // ===========================================================================

  router.get('/brain/repo-study', requireRead, (_req, res) => {
    res.json({ reports: store.getState().repoStudyReports });
  });

  router.post('/brain/repo-study', requireWrite, async (req: AuthedReq, res) => {
    const user = req.autcirUser!;
    const state = store.getState();
    const projectId = str(req.body?.projectId, 64) || undefined;
    const repositoryId = str(req.body?.repositoryId, 64) || undefined;
    const githubUrl = str(req.body?.githubUrl, 260) || undefined;
    const autoIngestToBrain = req.body?.autoIngestToBrain === true;
    const deepAiAnalysis = req.body?.deepAiAnalysis === true;

    let targetDir = '';
    let repoLabel = '';
    let resolvedRepoId = repositoryId;
    let sourceUrl = githubUrl;

    if (githubUrl) {
      if (!allowHostWorkspace) {
        res.status(403).json({ error: 'Cloning repositories is disabled on this server instance.' });
        return;
      }
      const cloned = await cloneRepositoryIntoWorkspace(getDefaultClonesRoot(), githubUrl);
      if (!cloned.ok) {
        res.status(400).json({ error: cloned.error });
        return;
      }
      targetDir = cloned.localPath;
      repoLabel = cloned.fullName;
      sourceUrl = `https://github.com/${cloned.fullName}`;

      // Ensure repository is attached if a project exists
      const targetProj =
        (projectId ? state.projects.find((p) => p.id === projectId) : undefined) ?? state.projects[0];
      if (targetProj) {
        let repo = state.repositories.find(
          (r) => r.projectId === targetProj.id && (r.fullName === cloned.fullName || r.localPath === cloned.localPath),
        );
        if (!repo) {
          const ts = nowIso();
          repo = {
            id: `repo-${randomUUID().slice(0, 8)}`,
            projectId: targetProj.id,
            provider: 'github',
            owner: cloned.owner,
            name: cloned.repoName,
            fullName: cloned.fullName,
            defaultBranch: cloned.defaultBranch,
            visibility: 'public',
            url: sourceUrl,
            localPath: cloned.localPath,
            syncStatus: 'synced',
            lastSyncedAt: ts,
            snapshot: null,
            createdAt: ts,
            updatedAt: ts,
          } satisfies Repository;
          state.repositories.unshift(repo);
        }
        resolvedRepoId = repo.id;
      }
    } else if (repositoryId) {
      const repo = state.repositories.find((r) => r.id === repositoryId);
      if (!repo) {
        res.status(404).json({ error: 'Selected repository not found' });
        return;
      }
      if (repo.localPath && existsSync(repo.localPath)) {
        targetDir = repo.localPath;
        repoLabel = repo.fullName;
        sourceUrl = repo.url;
      } else if (allowHostWorkspace) {
        targetDir = resolve(process.cwd());
        repoLabel = repo.fullName || basename(targetDir);
      } else {
        res.status(400).json({ error: 'Selected repository has no local checkout available to study.' });
        return;
      }
    } else {
      const attached = projectId
        ? state.repositories.find((r) => r.projectId === projectId && r.localPath && existsSync(r.localPath))
        : state.repositories.find((r) => r.localPath && existsSync(r.localPath));
      if (attached?.localPath) {
        targetDir = attached.localPath;
        repoLabel = attached.fullName;
        resolvedRepoId = attached.id;
        sourceUrl = attached.url;
      } else if (allowHostWorkspace) {
        targetDir = resolve(process.cwd());
        repoLabel = basename(targetDir);
      } else {
        res.status(400).json({ error: 'Attach a workspace repository or provide a GitHub URL to study.' });
        return;
      }
    }

    const rawReport = studyCodebaseDirectory(targetDir, repoLabel);
    const languageMap: Record<string, number> = Object.fromEntries(
      rawReport.languages.map((entry) => [entry.language, entry.files]),
    );
    const insights: RepoStudyInsightRecord[] = rawReport.insights.map((ins) => ({
      id: `ins-${randomUUID().slice(0, 8)}`,
      category: ins.category,
      title: ins.title,
      detail: ins.rule ? `${ins.summary} — ${ins.rule}` : ins.summary,
      evidencePaths: ins.evidencePaths,
      confidence: 0.9,
    }));

    let aiSummary: string | undefined;
    if (deepAiAnalysis) {
      const enriched = await runDeepGeminiStudy(
        rawReport.repoName,
        languageMap,
        rawReport.stackSignals,
        insights,
      );
      aiSummary = enriched.aiSummary;
      const existingTitles = new Set(insights.map((i) => i.title.toLowerCase()));
      for (const extra of enriched.extraInsights) {
        if (!existingTitles.has(extra.title.toLowerCase())) {
          existingTitles.add(extra.title.toLowerCase());
          insights.push(extra);
        }
      }
    }

    const ts = nowIso();
    const report: RepoStudyReportRecord = {
      id: `study-${randomUUID().slice(0, 8)}`,
      projectId,
      repositoryId: resolvedRepoId,
      repoLabel: rawReport.repoName,
      sourceUrl,
      rootDir: basename(targetDir),
      scannedFiles: rawReport.fileCount,
      languages: languageMap,
      stackSignals: rawReport.stackSignals,
      insights,
      aiSummary,
      createdAt: ts,
      createdBy: user.email,
    };

    const ingestedMemories: MemoryEntry[] = [];
    if (autoIngestToBrain) {
      const existingTitles = new Set(
        state.memoryEntries
          .filter((m) => m.status !== 'invalidated')
          .map((m) => m.title),
      );
      const uniqueInsights = dedupeNewInsightsForMemory(report.insights, existingTitles);
      for (const ins of uniqueInsights) {
        const entry: MemoryEntry = {
          id: `mem-${randomUUID().slice(0, 8)}`,
          type: mapInsightCategoryToMemoryType(ins.category),
          title: ins.title,
          content: redactSecrets(
            ins.evidencePaths.length > 0
              ? `${ins.detail}\nEvidence: ${ins.evidencePaths.join(', ')}`
              : ins.detail,
          ),
          scope: projectId ? (resolvedRepoId ? 'repository' : 'project') : 'organization',
          projectId,
          repositoryId: resolvedRepoId,
          source: `repo_study:${report.repoLabel}`,
          author: user.email,
          confidence: ins.confidence,
          version: 1,
          status: 'active',
          evidenceRefs: ins.evidencePaths,
          createdAt: ts,
          updatedAt: ts,
        };
        ins.ingestedMemoryId = entry.id;
        state.memoryEntries.unshift(entry);
        ingestedMemories.push(entry);
      }
    }

    store.upsertRepoStudyReport(report);

    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'brain:repo_study',
      resourceType: 'repo_study',
      resourceId: report.id,
      outcome: 'success',
      details: `Studied "${report.repoLabel}" (${report.scannedFiles} files, ${report.insights.length} insights, ${ingestedMemories.length} ingested to Brain)`,
    });

    res.status(201).json({ report, ingestedMemories });
  });

  router.post('/brain/repo-study/:reportId/ingest', requireWrite, (req: AuthedReq, res) => {
    const user = req.autcirUser!;
    const reportId = str(req.params.reportId, 80);
    const state = store.getState();
    const report = state.repoStudyReports.find((r) => r.id === reportId);
    if (!report) {
      res.status(404).json({ error: 'Repo study report not found' });
      return;
    }

    const selectedIds = Array.isArray(req.body?.insightIds)
      ? new Set(strArr(req.body.insightIds, 40, 80))
      : null;

    const candidates = report.insights.filter(
      (ins) => !ins.ingestedMemoryId && (!selectedIds || selectedIds.has(ins.id)),
    );
    const existingTitles = new Set(
      state.memoryEntries.filter((m) => m.status !== 'invalidated').map((m) => m.title),
    );
    const unique = dedupeNewInsightsForMemory(candidates, existingTitles);

    const ts = nowIso();
    const ingestedMemories: MemoryEntry[] = [];
    for (const ins of unique) {
      const entry: MemoryEntry = {
        id: `mem-${randomUUID().slice(0, 8)}`,
        type: mapInsightCategoryToMemoryType(ins.category),
        title: ins.title,
        content: redactSecrets(
          ins.evidencePaths.length > 0
            ? `${ins.detail}\nEvidence: ${ins.evidencePaths.join(', ')}`
            : ins.detail,
        ),
        scope: report.projectId ? (report.repositoryId ? 'repository' : 'project') : 'organization',
        projectId: report.projectId,
        repositoryId: report.repositoryId,
        source: `repo_study:${report.repoLabel}`,
        author: user.email,
        confidence: ins.confidence,
        version: 1,
        status: 'active',
        evidenceRefs: ins.evidencePaths,
        createdAt: ts,
        updatedAt: ts,
      };
      ins.ingestedMemoryId = entry.id;
      state.memoryEntries.unshift(entry);
      ingestedMemories.push(entry);
    }

    store.upsertRepoStudyReport(report);
    store.appendAudit({
      actorUserId: user.id,
      actorEmail: user.email,
      actorRole: user.role,
      action: 'brain:repo_study_ingest',
      resourceType: 'repo_study',
      resourceId: report.id,
      outcome: 'success',
      details: `Ingested ${ingestedMemories.length} insight(s) from "${report.repoLabel}" into Central Brain Memory`,
    });

    res.json({ report, ingestedMemories });
  });

  router.delete('/brain/repo-study/:reportId', requireWrite, (req: AuthedReq, res) => {
    const reportId = str(req.params.reportId, 80);
    if (!store.deleteRepoStudyReport(reportId)) {
      res.status(404).json({ error: 'Repo study report not found' });
      return;
    }
    res.json({ ok: true });
  });

  return router;
}
