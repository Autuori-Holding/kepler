import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
  type ReactElement,
} from 'react';
import {
  Activity,
  ArrowUp,
  BookOpen,
  Bot,
  Brain,
  Check,
  ChevronDown,
  Cpu,
  GitBranch,
  Globe,
  Layers,
  LayoutGrid,
  Lock,
  MessageSquare,
  Mic,
  MicOff,
  Network,
  Paperclip,
  Plug,
  Plus,
  Puzzle,
  ShieldAlert,
  ShieldCheck,
  Slash,
  Sparkles,
  Square,
  Store,
  Terminal,
  Unlock,
  X,
  Zap,
} from 'lucide-react';
import type { ClientBrainAttachment } from '../apiClient';
import { AnchoredMenu } from '../components/AnchoredMenu';
import type {
  Agent,
  AgentSkill,
  EngineeringVertical,
  HerdrCliProfile,
  ModelRoute,
  Repository,
} from '../../../../shared/commandCenter';
import {
  type InstalledMcpServer,
  type InstalledPlugin,
} from '../../../../shared/storeCatalog';

import { cliStateLabel, cliUnavailableReason, groupCliChoices } from '../composerCliChoices';

/** Auto and the built-in Gemini models answer on the built-in key; anything else needs a route. */
const BUILTIN_RUNNABLE_MODELS = new Set(['auto', 'gemini-4-hydrogen', 'gemini-3.1-flash-lite']);
import { modelChoiceAfterCliChange, modelChoicesForCli } from '../modelChoices';
import { switchPopoverKind, togglePopoverKind, type PopoverState } from '../popoverSwitch';
import {
  detectComposerTrigger,
  filterMentions,
  filterSlashWorkflows,
  type MentionItem,
  type SlashWorkflowItem,
} from '../agentManagerHelpers';

export type ComposerMode = 'planning' | 'fast';
export type ComposerPermissionMode = 'ask_always' | 'ask_edits' | 'autonomous' | 'full_access';
type ComposerPopoverKind = 'quick' | 'mode' | 'model' | 'permissions' | 'cli' | 'vertical' | 'agent' | 'stack';

const PERMISSION_OPTIONS: Array<{
  id: ComposerPermissionMode;
  label: string;
  shortLabel: string;
  description: string;
  icon: 'lock' | 'shield' | 'zap' | 'unlock';
}> = [
  {
    id: 'ask_always',
    label: 'Ask always',
    shortLabel: 'Ask always',
    description: 'Ask before running shell commands or editing workspace files',
    icon: 'lock',
  },
  {
    id: 'ask_edits',
    label: 'Ask edits',
    shortLabel: 'Ask edits',
    description: 'Read codebase freely; propose edits & diffs for review before applying',
    icon: 'shield',
  },
  {
    id: 'autonomous',
    label: 'Autonomous (Guarded)',
    shortLabel: 'Autonomous',
    description: 'Edit files & run workspace tests automatically with EROS policy gate',
    icon: 'zap',
  },
  {
    id: 'full_access',
    label: 'Full access',
    shortLabel: 'Full access',
    description: 'Full execution across worktree & subagents (Command Guard always active)',
    icon: 'unlock',
  },
];

// One icon scale for the whole composer: small inside chips, medium in controls, large for the send action.
const ICON_SM = 12;
const ICON_MD = 14;
const ICON_LG = 16;

interface Props {
  compact: boolean;
  busy: boolean;
  streaming?: boolean;
  canManage: boolean;
  composerMode: ComposerMode;
  onChangeMode: (mode: ComposerMode) => void;
  permissionMode?: ComposerPermissionMode;
  onChangePermissionMode?: (mode: ComposerPermissionMode) => void;
  selectedModelId?: string;
  onChangeModelId?: (modelId: string, routeId?: string) => void;
  modelRoutes?: ModelRoute[];
  dockCliId: string;
  onChangeCliId: (cliId: string) => void;
  selectedVerticalId: string;
  onChangeVerticalId: (verticalId: string) => void;
  selectedAgentId?: string;
  onChangeAgentId?: (agentId: string) => void;
  dockPrompt: string;
  onChangePrompt: (prompt: string) => void;
  herdrCatalog: HerdrCliProfile[];
  verticals: EngineeringVertical[];
  repositories: Repository[];
  verticalCliBindings: Record<string, string>;
  agents?: Agent[];
  skills?: AgentSkill[];
  mcpServers?: InstalledMcpServer[];
  plugins?: InstalledPlugin[];
  activeSkillSlugs?: string[] | null;
  onToggleSkillSlug?: (slug: string) => void;
  activeMcpIds?: string[] | null;
  onToggleMcpId?: (id: string) => void;
  activePluginIds?: string[] | null;
  onTogglePluginId?: (id: string) => void;
  includeBestPractices?: boolean;
  onToggleBestPractices?: () => void;
  bestPracticesCount?: number;
  swarmReview?: boolean;
  onToggleSwarmReview?: () => void;
  attachments?: ClientBrainAttachment[];
  onChangeAttachments?: (next: ClientBrainAttachment[]) => void;
  onSelectRepoId: (repoId: string) => void;
  onSubmit: (overridePrompt?: string) => Promise<void>;
  onStopStream?: () => void;
  onSpawnSquad: () => Promise<void>;
  onProbeCapabilities: () => Promise<void>;
  onOpenMandateForm: () => void;
  onOpenAgentStudio?: (mode: 'agent' | 'vertical') => void;
  onOpenMarket?: () => void;
  onOpenModelSettings?: () => void;
  onOpenRepoStudy?: () => void;
  onOpenBrowser?: (url?: string) => void;
}

export function AntigravityComposer({
  compact,
  busy,
  streaming = false,
  canManage,
  composerMode,
  onChangeMode,
  permissionMode: externalPermMode,
  onChangePermissionMode,
  selectedModelId = 'auto',
  onChangeModelId,
  modelRoutes = [],
  dockCliId,
  onChangeCliId,
  selectedVerticalId,
  onChangeVerticalId,
  selectedAgentId = '',
  onChangeAgentId,
  dockPrompt,
  onChangePrompt,
  herdrCatalog,
  verticals,
  repositories,
  verticalCliBindings,
  agents = [],
  skills = [],
  mcpServers = [],
  plugins = [],
  activeSkillSlugs = null,
  onToggleSkillSlug,
  activeMcpIds = null,
  onToggleMcpId,
  activePluginIds = null,
  onTogglePluginId,
  includeBestPractices = true,
  onToggleBestPractices,
  bestPracticesCount = 0,
  swarmReview = false,
  onToggleSwarmReview,
  attachments = [],
  onChangeAttachments,
  onSelectRepoId,
  onSubmit,
  onStopStream,
  onSpawnSquad,
  onProbeCapabilities,
  onOpenMandateForm,
  onOpenAgentStudio,
  onOpenMarket,
  onOpenModelSettings,
  onOpenRepoStudy,
  onOpenBrowser,
}: Props): ReactElement {
  const [localPermMode, setLocalPermMode] = useState<ComposerPermissionMode>('ask_edits');
  const permissionMode = externalPermMode ?? localPermMode;
  const setPermissionMode = (next: ComposerPermissionMode) => {
    setLocalPermMode(next);
    onChangePermissionMode?.(next);
  };

  const [openPopover, setOpenPopover] = useState<PopoverState<ComposerPopoverKind> | null>(null);
  const popoverKind = openPopover?.kind ?? null;
  const closePopover = (): void => setOpenPopover(null);
  const togglePopover = (kind: ComposerPopoverKind, anchor: HTMLElement): void =>
    setOpenPopover((current) => togglePopoverKind(current, kind, anchor));
  const switchPopover = (kind: ComposerPopoverKind): void =>
    setOpenPopover((current) => switchPopoverKind(current, kind));
  const [highlightIdx, setHighlightIdx] = useState(0);
  const [dismissedTrigger, setDismissedTrigger] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [listening, setListening] = useState(false);
  const cardRef = useRef<HTMLFormElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  // The composer grows with what is typed, up to a cap, instead of scrolling inside a fixed three-row box.
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [dockPrompt, compact]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const recognitionRef = useRef<{ stop: () => void } | null>(null);
  const promptRef = useRef(dockPrompt);
  promptRef.current = dockPrompt;

  type SpeechRecognitionCtor = new () => {
    lang: string;
    continuous: boolean;
    interimResults: boolean;
    onresult: ((ev: { results: ArrayLike<{ 0?: { transcript?: string }; isFinal?: boolean }> }) => void) | null;
    onerror: (() => void) | null;
    onend: (() => void) | null;
    start: () => void;
    stop: () => void;
  };
  const speechCtor = useMemo(() => {
    if (typeof window === 'undefined') return undefined;
    const w = window as unknown as {
      SpeechRecognition?: SpeechRecognitionCtor;
      webkitSpeechRecognition?: SpeechRecognitionCtor;
    };
    return w.SpeechRecognition ?? w.webkitSpeechRecognition;
  }, []);

  useEffect(() => {
    return () => {
      try {
        recognitionRef.current?.stop();
      } catch {
        // Ignore cleanup stop errors
      }
      recognitionRef.current = null;
    };
  }, []);

  const toggleVoiceDictation = () => {
    if (listening) {
      try {
        recognitionRef.current?.stop();
      } catch {
        // Ignore stop errors
      }
      recognitionRef.current = null;
      setListening(false);
      return;
    }
    if (!speechCtor) return;
    const rec = new speechCtor();
    rec.lang = typeof navigator !== 'undefined' && navigator.language ? navigator.language : 'en-US';
    rec.continuous = true;
    rec.interimResults = false;
    rec.onresult = (ev) => {
      const parts: string[] = [];
      for (let i = 0; i < ev.results.length; i += 1) {
        const res = ev.results[i];
        if (res?.isFinal && res[0]?.transcript) {
          parts.push(res[0].transcript.trim());
        }
      }
      const spoken = parts.join(' ').trim();
      if (spoken) {
        const base = promptRef.current.trim();
        onChangePrompt(base ? `${base} ${spoken}` : spoken);
      }
    };
    rec.onerror = () => {
      setListening(false);
      recognitionRef.current = null;
    };
    rec.onend = () => {
      setListening(false);
      recognitionRef.current = null;
    };
    recognitionRef.current = rec;
    setListening(true);
    try {
      rec.start();
    } catch {
      setListening(false);
      recognitionRef.current = null;
    }
  };

  const readFilesToAttachments = (fileList: FileList | File[]) => {
    if (!onChangeAttachments) return;
    const files = Array.from(fileList).slice(0, Math.max(0, 4 - attachments.length));
    for (const file of files) {
      if (file.size > 3_500_000) continue;
      const reader = new FileReader();
      reader.onload = () => {
        const result = typeof reader.result === 'string' ? reader.result : '';
        const base64 = result.includes(',') ? result.split(',')[1] : result;
        if (!base64) return;
        onChangeAttachments([
          ...attachments,
          {
            name: file.name || 'pasted-image.png',
            mimeType: file.type || 'text/plain',
            dataBase64: base64,
            sizeBytes: file.size,
          },
        ]);
      };
      reader.readAsDataURL(file);
    }
  };

  const handleDrop = (e: DragEvent<HTMLFormElement>) => {
    e.preventDefault();
    setDragging(false);
    if (e.dataTransfer?.files?.length) {
      readFilesToAttachments(e.dataTransfer.files);
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.files;
    if (items && items.length > 0) {
      readFilesToAttachments(items);
    }
  };

  const activeVertical = useMemo(
    () => verticals.find((v) => v.id === selectedVerticalId) ?? verticals[0],
    [verticals, selectedVerticalId],
  );
  const boundProfile = useMemo(
    () => herdrCatalog.find((c) => c.id === dockCliId),
    [herdrCatalog, dockCliId],
  );
  const selectedAgent = useMemo(
    () => agents.find((a) => a.id === selectedAgentId) ?? null,
    [agents, selectedAgentId],
  );
  // The models this CLI can really run: its own list, or the configured routes, or none. Never all of them.
  const modelChoices = useMemo(() => modelChoicesForCli(boundProfile, modelRoutes ?? []), [boundProfile, modelRoutes]);
  const dynamicModels = modelChoices.choices;

  const activeModel = useMemo(
    () => dynamicModels.find((m) => m.id === selectedModelId) ?? dynamicModels[0],
    [dynamicModels, selectedModelId],
  );

  // The chat brain runs a model from the CLI's list only when the CLI runs it (Claude Code, subscription)
  // or a route configures its key. Say so in the pill, so nothing reads as if it were answering when it is not.
  const runsInClaudeCli = (choice: { id: string }): boolean =>
    boundProfile?.id === 'claude-code' && (boundProfile.models ?? []).includes(choice.id);
  const runsOnBuiltin = (choice: { id: string; routeId?: string }): boolean =>
    !choice.routeId && !BUILTIN_RUNNABLE_MODELS.has(choice.id) && !runsInClaudeCli(choice);
  const modelFallsBack = activeModel ? runsOnBuiltin(activeModel) : false;

  // Changing the CLI drops a model it cannot run, so the composer never shows a selection the CLI would ignore.
  const selectCli = (cliId: string) => {
    const nextProfile = herdrCatalog.find((c) => c.id === cliId);
    if (!nextProfile?.binaryInstalledLocally) return;
    const nextChoices = modelChoicesForCli(nextProfile, modelRoutes ?? []);
    const next = modelChoiceAfterCliChange(nextChoices, selectedModelId);
    if (next?.id !== selectedModelId) onChangeModelId?.(next?.id ?? '', next?.routeId);
    onChangeCliId(cliId);
  };

  const cliGroups = useMemo(() => groupCliChoices(herdrCatalog), [herdrCatalog]);

  const activePermission = useMemo(
    () => PERMISSION_OPTIONS.find((p) => p.id === permissionMode) ?? PERMISSION_OPTIONS[1],
    [permissionMode],
  );

  const approvedSkills = useMemo(() => skills.filter((s) => s.trustStatus === 'approved'), [skills]);
  const enabledMcps = useMemo(() => mcpServers.filter((m) => m.enabled), [mcpServers]);
  const enabledPlugins = useMemo(() => plugins.filter((p) => p.enabled), [plugins]);

  const activeSkillsCount = activeSkillSlugs === null ? approvedSkills.length : activeSkillSlugs.length;
  const activeMcpsCount = activeMcpIds === null ? enabledMcps.length : activeMcpIds.length;
  const activePluginsCount = activePluginIds === null ? enabledPlugins.length : activePluginIds.length;
  const totalDynamicStackCount = activeSkillsCount + activeMcpsCount + activePluginsCount + (includeBestPractices ? 1 : 0);

  const trigger = useMemo(() => detectComposerTrigger(dockPrompt), [dockPrompt]);
  const triggerSignature = trigger ? `${trigger.kind}:${trigger.startIndex}:${trigger.query}` : null;

  const slashItems = useMemo(() => {
    if (trigger?.kind !== '/') return [];
    const base = filterSlashWorkflows(trigger.query);
    const q = trigger.query.trim().toLowerCase();
    const skillCommands: SlashWorkflowItem[] = approvedSkills
      .filter((s) => !q || s.slug.toLowerCase().includes(q) || s.name.toLowerCase().includes(q) || 'skill'.includes(q))
      .slice(0, 5)
      .map((s) => ({
        command: `/skill:${s.slug}`,
        title: s.name,
        description: `Approved SKILL.md · ${s.description.slice(0, 72)}`,
        mode: 'planning' as const,
        templatePrompt: `@skill:${s.slug} `,
      }));
    return [...base, ...skillCommands].slice(0, 12);
  }, [trigger, approvedSkills]);

  const activeSlashMode = useMemo<null | { kind: 'swarm' | 'browser' | 'btw'; title: string; subtitle: string }>(() => {
    const trimmed = dockPrompt.trim();
    if (/^\/swarm(?:\s|$)/i.test(trimmed)) {
      return {
        kind: 'swarm',
        title: 'Swarm Coordinator Active',
        subtitle: 'Spawns parallel specialists + Shared Message Board + Live Browser Verifier',
      };
    }
    if (/^\/browser(?:\s|$)/i.test(trimmed)) {
      return {
        kind: 'browser',
        title: 'Live /browser Verifier',
        subtitle: 'Opens embedded preview, Chrome DevTools MCP bridge & live DOM/SEO audit',
      };
    }
    if (/^\/btw(?:\s|$)/i.test(trimmed)) {
      return {
        kind: 'btw',
        title: 'Side Question (/btw)',
        subtitle: 'Runs in the right panel without disrupting the main conversation thread',
      };
    }
    return null;
  }, [dockPrompt]);

  const mentionItems = useMemo(() => {
    if (trigger?.kind !== '@') return [];
    const base = filterMentions(trigger.query, verticals, herdrCatalog, repositories);
    const q = trigger.query.trim().toLowerCase();
    const extra: MentionItem[] = [];
    for (const a of agents) {
      if (!q || a.name.toLowerCase().includes(q) || a.provider.toLowerCase().includes(q)) {
        extra.push({
          kind: 'vertical',
          id: a.assignedVerticalIds[0] || selectedVerticalId,
          token: `@${a.name.replace(/\s+/g, '-')}`,
          label: a.name,
          meta: `Custom Agent · ${a.provider} (${a.model || 'auto'})`,
        });
      }
    }
    for (const s of skills.slice(0, 8)) {
      if (!q || s.slug.toLowerCase().includes(q) || s.name.toLowerCase().includes(q)) {
        extra.push({
          kind: 'repo',
          id: '',
          token: `@skill:${s.slug}`,
          label: s.name,
          meta: `Skill · ${s.category} (${s.trustStatus})`,
        });
      }
    }
    return [...extra.slice(0, 4), ...base].slice(0, 10);
  }, [trigger, verticals, herdrCatalog, repositories, agents, skills, selectedVerticalId]);

  const autocompleteVisible =
    Boolean(trigger) &&
    triggerSignature !== dismissedTrigger &&
    ((trigger?.kind === '/' && slashItems.length > 0) ||
      (trigger?.kind === '@' && mentionItems.length > 0));

  useEffect(() => {
    setHighlightIdx(0);
  }, [triggerSignature]);

  const applySlashWorkflow = (wf: SlashWorkflowItem) => {
    setDismissedTrigger(null);
    closePopover();
    if (wf.mode === 'action') {
      if (wf.actionId === 'btw') {
        onChangePrompt('/btw ');
        textareaRef.current?.focus();
        return;
      }
      onChangePrompt('');
      if (wf.actionId === 'spawn_squad') void onSpawnSquad();
      else if (wf.actionId === 'probe') void onProbeCapabilities();
      else if (wf.actionId === 'mandate') onOpenMandateForm();
      else if (wf.actionId === 'open_browser') onOpenBrowser?.();
      return;
    }
    onChangeMode(wf.mode);
    if (wf.verticalId) onChangeVerticalId(wf.verticalId);
    onChangePrompt(wf.templatePrompt || '');
    textareaRef.current?.focus();
  };

  const applyMention = (item: MentionItem) => {
    if (!trigger) return;
    const prefix = dockPrompt.slice(0, trigger.startIndex);
    const nextText = `${prefix}${item.token} `;
    onChangePrompt(nextText);
    setDismissedTrigger(null);
    if (item.kind === 'vertical' && item.id) onChangeVerticalId(item.id);
    else if (item.kind === 'cli' && item.id) selectCli(item.id);
    else if (item.kind === 'repo' && item.id) onSelectRepoId(item.id);
    textareaRef.current?.focus();
  };

  const insertTriggerChar = (ch: '/' | '@') => {
    closePopover();
    const trimmed = dockPrompt;
    const next = trimmed.length === 0 || /\s$/.test(trimmed) ? `${trimmed}${ch}` : `${trimmed} ${ch}`;
    onChangePrompt(next);
    setDismissedTrigger(null);
    textareaRef.current?.focus();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (autocompleteVisible && trigger) {
      const count = trigger.kind === '/' ? slashItems.length : mentionItems.length;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setHighlightIdx((idx) => (idx + 1) % count);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setHighlightIdx((idx) => (idx - 1 + count) % count);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        if (trigger.kind === '/' && slashItems[highlightIdx]) {
          applySlashWorkflow(slashItems[highlightIdx]);
        } else if (trigger.kind === '@' && mentionItems[highlightIdx]) {
          applyMention(mentionItems[highlightIdx]);
        }
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setDismissedTrigger(triggerSignature);
        return;
      }
    }

    if (e.key === 'Escape' && popoverKind) {
      e.preventDefault();
      closePopover();
      return;
    }

    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      if (!busy && canManage && dockPrompt.trim()) {
        void onSubmit();
      }
    }
  };

  const handleFormSubmit = (e: FormEvent) => {
    e.preventDefault();
    closePopover();
    void onSubmit();
  };

  return (
    <form
      ref={cardRef}
      className={`ag-composer-card kp-ag-composer-v2${dragging ? ' dragging' : ''}`}
      onSubmit={handleFormSubmit}
      onDragOver={(e) => {
        e.preventDefault();
        if (!dragging) setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={handleDrop}
    >
      {/* Live / Slash Workflow or @ Mention Autocomplete Menu */}
      {autocompleteVisible && trigger && (
        <div
          className="ag-autocomplete"
          role="listbox"
          aria-label={trigger.kind === '/' ? 'Slash workflows' : 'Context mentions'}
        >
          <div className="ag-autocomplete-head">
            <span>
              {trigger.kind === '/' ? 'Slash Workflows' : 'Mention Repo, Agent, Skill, or CLI'}
            </span>
            <span className="cc-mono">↑↓ · Enter · Esc</span>
          </div>
          {trigger.kind === '/'
            ? slashItems.map((wf, idx) => (
                <button
                  key={wf.command}
                  type="button"
                  role="option"
                  aria-selected={idx === highlightIdx}
                  className={`ag-autocomplete-item ${idx === highlightIdx ? 'active' : ''}`}
                  onMouseEnter={() => setHighlightIdx(idx)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applySlashWorkflow(wf);
                  }}
                >
                  <div className="ag-autocomplete-main">
                    <span className="ag-autocomplete-cmd">{wf.command}</span>
                    <span className="ag-autocomplete-title">{wf.title}</span>
                  </div>
                  <div className="ag-autocomplete-desc">{wf.description}</div>
                </button>
              ))
            : mentionItems.map((item, idx) => (
                <button
                  key={`${item.kind}-${item.token}-${idx}`}
                  type="button"
                  role="option"
                  aria-selected={idx === highlightIdx}
                  className={`ag-autocomplete-item ${idx === highlightIdx ? 'active' : ''}`}
                  onMouseEnter={() => setHighlightIdx(idx)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applyMention(item);
                  }}
                >
                  <div className="ag-autocomplete-main">
                    <span className="ag-autocomplete-cmd">{item.token}</span>
                    <span className="ag-autocomplete-title">{item.label}</span>
                  </div>
                  <div className="ag-autocomplete-desc">{item.meta}</div>
                </button>
              ))}
        </div>
      )}

      {/* + Add Context & Actions Popover */}
      {popoverKind === 'quick' && (
        <AnchoredMenu anchor={openPopover?.anchor ?? null} onClose={closePopover} label="Add context or action" className="kp-popover-responsive">
          <div className="ag-popover-head">Context &amp; Actions</div>
          {onChangeAttachments && (
            <button
              type="button"
              className="ag-popover-item"
              onClick={() => {
                closePopover();
                fileInputRef.current?.click();
              }}
            >
              <span className="ag-popover-item-left">
                <Paperclip size={ICON_MD} />
                <span>
                  <strong>Attach Files or Screenshots</strong>
                  <span className="ag-popover-sub">Add code, logs, specs, or images</span>
                </span>
              </span>
            </button>
          )}
          <button type="button" className="ag-popover-item" onClick={() => insertTriggerChar('@')}>
            <span className="ag-popover-item-left">
              <Sparkles size={ICON_MD} />
              <span>
                <strong>Mention @Agent, @Repo or @Skill</strong>
                <span className="ag-popover-sub">Bind dynamic context directly inside your prompt</span>
              </span>
            </span>
          </button>
          <button type="button" className="ag-popover-item" onClick={() => insertTriggerChar('/')}>
            <span className="ag-popover-item-left">
              <Slash size={ICON_MD} />
              <span>
                <strong>Browse / Slash Workflows</strong>
                <span className="ag-popover-sub">/plan · /browser · /security-audit · /ci-triage</span>
              </span>
            </span>
          </button>
          <button
            type="button"
            className="ag-popover-item"
            onClick={() => switchPopover('stack')}
          >
            <span className="ag-popover-item-left">
              <Plug size={ICON_MD} />
              <span>
                <strong>Context Stack ({totalDynamicStackCount})</strong>
                <span className="ag-popover-sub">Skills, MCP servers, plugins and Brain rules for this turn</span>
              </span>
            </span>
          </button>
          <button
            type="button"
            className="ag-popover-item"
            onClick={() => {
              closePopover();
              onChangeMode('planning');
              onChangePrompt('/swarm ');
              textareaRef.current?.focus();
            }}
          >
            <span className="ag-popover-item-left">
              <Network size={ICON_MD} style={{ color: 'var(--cc-accent)' }} />
              <span>
                <strong>Launch /swarm Parallel Agents</strong>
                <span className="ag-popover-sub">Coordinated multi-specialist team + Shared Message Board</span>
              </span>
            </span>
          </button>
          {onOpenBrowser && (
            <button
              type="button"
              className="ag-popover-item"
              onClick={() => {
                closePopover();
                onOpenBrowser();
              }}
            >
              <span className="ag-popover-item-left">
                <Globe size={ICON_MD} style={{ color: 'var(--cc-accent)' }} />
                <span>
                  <strong>Open /browser Preview</strong>
                  <span className="ag-popover-sub">Inspect live app URL, Chrome MCP, DOM Snapshot &amp; Click-to-Fix</span>
                </span>
              </span>
            </button>
          )}
          {onOpenRepoStudy && (
            <button
              type="button"
              className="ag-popover-item"
              onClick={() => {
                closePopover();
                onOpenRepoStudy();
              }}
            >
              <span className="ag-popover-item-left">
                <BookOpen size={ICON_MD} style={{ color: 'var(--cc-accent)' }} />
                <span>
                  <strong>Study Repository &amp; Extract Rules</strong>
                  <span className="ag-popover-sub">Analyze any GitHub or local repo into Brain</span>
                </span>
              </span>
            </button>
          )}
          {onOpenAgentStudio && (
            <button
              type="button"
              className="ag-popover-item"
              onClick={() => {
                closePopover();
                onOpenAgentStudio('agent');
              }}
            >
              <span className="ag-popover-item-left">
                <Bot size={ICON_MD} style={{ color: 'var(--cc-accent)' }} />
                <span>
                  <strong>Create Custom Agent</strong>
                  <span className="ag-popover-sub">Configure system prompt, skills, MCP, and CLI runtime</span>
                </span>
              </span>
            </button>
          )}
          <button
            type="button"
            className="ag-popover-item"
            disabled={busy || !canManage}
            onClick={() => {
              closePopover();
              void onSpawnSquad();
            }}
          >
            <span className="ag-popover-item-left">
              <LayoutGrid size={ICON_MD} />
              <span>
                <strong>Spawn 3-Agent Squad</strong>
                <span className="ag-popover-sub">Backend · Frontend · Security in parallel</span>
              </span>
            </span>
          </button>
          <button
            type="button"
            className="ag-popover-item"
            disabled={busy}
            onClick={() => {
              closePopover();
              void onProbeCapabilities();
            }}
          >
            <span className="ag-popover-item-left">
              <Activity size={ICON_MD} />
              <span>
                <strong>Run Capability Probe</strong>
                <span className="ag-popover-sub">Check Herdr, MCP, EROS, OTLP &amp; GitHub status</span>
              </span>
            </span>
          </button>
          <button
            type="button"
            className="ag-popover-item"
            onClick={() => {
              closePopover();
              onOpenMandateForm();
            }}
          >
            <span className="ag-popover-item-left">
              <GitBranch size={ICON_MD} />
              <span>
                <strong>Assign Continuous Mandate</strong>
                <span className="ag-popover-sub">Autonomous monitoring &amp; maintenance loop</span>
              </span>
            </span>
          </button>
        </AnchoredMenu>
      )}

      {/* Plan / Fast Execution Mode Popover */}
      {popoverKind === 'mode' && (
        <AnchoredMenu anchor={openPopover?.anchor ?? null} onClose={closePopover} label="Execution mode" className="kp-popover-responsive">
          <div className="ag-popover-head">Execution Mode</div>
          <button
            type="button"
            className={`ag-popover-item ${composerMode === 'planning' ? 'active' : ''}`}
            onClick={() => {
              onChangeMode('planning');
              closePopover();
            }}
          >
            <span className="ag-popover-item-left">
              <Sparkles size={ICON_MD} />
              <span>
                <strong>Plan</strong>
                <span className="ag-popover-sub">Multi-step orchestration with inspectable plan &amp; diff review</span>
              </span>
            </span>
            {composerMode === 'planning' && <Check size={ICON_MD} style={{ color: 'var(--cc-accent)', flexShrink: 0 }} />}
          </button>
          <button
            type="button"
            className={`ag-popover-item ${composerMode === 'fast' ? 'active' : ''}`}
            onClick={() => {
              onChangeMode('fast');
              closePopover();
            }}
          >
            <span className="ag-popover-item-left">
              <Zap size={ICON_MD} />
              <span>
                <strong>Fast</strong>
                <span className="ag-popover-sub">Dispatch directly on the selected CLI runner &amp; follow live output</span>
              </span>
            </span>
            {composerMode === 'fast' && <Check size={ICON_MD} style={{ color: 'var(--cc-accent)', flexShrink: 0 }} />}
          </button>
          {onToggleSwarmReview && (
            <>
              <div className="ag-popover-head" style={{ marginTop: 4 }}>Verification</div>
              <button
                type="button"
                className={`ag-popover-item ${swarmReview ? 'active' : ''}`}
                onClick={() => onToggleSwarmReview()}
              >
                <span className="ag-popover-item-left">
                  <ShieldCheck size={ICON_MD} />
                  <span>
                    <strong>Swarm Critic Pass</strong>
                    <span className="ag-popover-sub">Independent second-model verification before sign-off</span>
                  </span>
                </span>
                {swarmReview && <Check size={ICON_MD} style={{ color: 'var(--cc-accent)', flexShrink: 0 }} />}
              </button>
            </>
          )}
        </AnchoredMenu>
      )}

      {/* Dynamic Multi-Model Picker Popover */}
      {popoverKind === 'model' && (
        <AnchoredMenu anchor={openPopover?.anchor ?? null} onClose={closePopover} label="Select AI model" className="ag-popover-tall kp-popover-responsive">
          <div className="ag-popover-head">
            <span>Model Router ({dynamicModels.length})</span>
            <span className="cc-mono">{modelChoices.mode === 'cli-models' ? 'CLI list' : modelChoices.mode === 'open-models' ? 'Open list' : modelChoices.mode === 'own-picker' ? 'CLI picks' : 'All routes'}</span>
          </div>
          <div className="ag-popover-sub" style={{ padding: '0 8px 6px' }}>{modelChoices.note}</div>
          {dynamicModels.map((m) => {
            const active = m.id === activeModel?.id;
            return (
              <button
                key={`${m.id}-${m.routeId || 'builtin'}`}
                type="button"
                className={`ag-popover-item ${active ? 'active' : ''}`}
                onClick={() => {
                  onChangeModelId?.(m.id, m.routeId);
                  closePopover();
                }}
              >
                <span className="ag-popover-item-left">
                  <Cpu size={ICON_MD} style={{ color: 'var(--cc-accent)' }} />
                  <span>
                    <strong>{m.label}</strong>
                    <span className="ag-popover-sub">
                      {m.provider} · {m.summary}
                      {runsOnBuiltin(m)
                        ? ' · needs its key in Models & Keys'
                        : runsInClaudeCli(m)
                          ? ' · runs in Claude Code with your subscription'
                          : ''}
                    </span>
                  </span>
                </span>
                {active && <Check size={ICON_MD} style={{ color: 'var(--cc-accent)', flexShrink: 0 }} />}
              </button>
            );
          })}
          {modelChoices.needsRoute && onOpenModelSettings && (
            <button
              type="button"
              className="ag-popover-item"
              onClick={() => {
                closePopover();
                onOpenModelSettings();
              }}
            >
              <span className="ag-popover-item-left">
                <Cpu size={ICON_MD} />
                <span>
                  <strong>Configure a route in Models &amp; Keys</strong>
                  <span className="ag-popover-sub">This CLI has no model configured yet</span>
                </span>
              </span>
            </button>
          )}
          {herdrCatalog.length > 0 && (
            <>
              <div className="ag-popover-head" style={{ marginTop: 6 }}>
                <span>CLI Execution Engine</span>
              </div>
              <button
                type="button"
                className="ag-popover-item"
                onClick={() => switchPopover('cli')}
              >
                <span className="ag-popover-item-left">
                  <Terminal size={ICON_MD} />
                  <span>
                    <strong>{boundProfile?.name || dockCliId}</strong>
                    <span className="ag-popover-sub">Click to switch between {herdrCatalog.length} Herdr CLI engines</span>
                  </span>
                </span>
              </button>
            </>
          )}
        </AnchoredMenu>
      )}

      {/* 4-Level Permissions Popover */}
      {popoverKind === 'permissions' && (
        <AnchoredMenu anchor={openPopover?.anchor ?? null} onClose={closePopover} label="Agent permissions" className="kp-popover-responsive">
          <div className="ag-popover-head">
            <span>Execution Permissions</span>
            <span className="cc-mono">EROS</span>
          </div>
          {PERMISSION_OPTIONS.map((opt) => {
            const active = opt.id === permissionMode;
            return (
              <button
                key={opt.id}
                type="button"
                className={`ag-popover-item ${active ? 'active' : ''}`}
                onClick={() => {
                  setPermissionMode(opt.id);
                  if (opt.id === 'autonomous' || opt.id === 'full_access') {
                    onChangeMode('planning');
                  }
                  closePopover();
                }}
              >
                <span className="ag-popover-item-left">
                  {opt.icon === 'lock' && <Lock size={ICON_MD} />}
                  {opt.icon === 'shield' && <ShieldCheck size={ICON_MD} style={{ color: 'var(--cc-accent)' }} />}
                  {opt.icon === 'zap' && <Zap size={ICON_MD} style={{ color: 'var(--cc-warn)' }} />}
                  {opt.icon === 'unlock' && <Unlock size={ICON_MD} style={{ color: 'var(--cc-warn)' }} />}
                  <span>
                    <strong>{opt.label}</strong>
                    <span className="ag-popover-sub">{opt.description}</span>
                  </span>
                </span>
                {active && <Check size={ICON_MD} style={{ color: 'var(--cc-accent)', flexShrink: 0 }} />}
              </button>
            );
          })}
          <div
            style={{
              marginTop: 6,
              padding: '8px 10px',
              borderRadius: 6,
              background: 'var(--cc-surface-2)',
              border: '1px solid var(--cc-border)',
              fontSize: 11.5,
              color: 'var(--cc-text-2)',
              display: 'flex',
              alignItems: 'center',
              gap: 6,
            }}
          >
            <ShieldAlert size={ICON_MD} style={{ color: 'var(--cc-ok)', flexShrink: 0 }} />
            <span>Kepler Command Guard remains permanently active across all levels.</span>
          </div>
        </AnchoredMenu>
      )}

      {/* Dynamic Context Stack Popover (Skills, MCP, Plugins, Brain Lessons) */}
      {popoverKind === 'stack' && (
        <AnchoredMenu anchor={openPopover?.anchor ?? null} onClose={closePopover} label="Dynamic context stack" className="ag-popover-tall kp-popover-responsive">
          <div className="ag-popover-head">
            <span>Dynamic Context Stack</span>
            <span className="cc-mono">Per turn</span>
          </div>

          <button
            type="button"
            className={`ag-popover-item ${includeBestPractices ? 'active' : ''}`}
            onClick={() => onToggleBestPractices?.()}
          >
            <span className="ag-popover-item-left">
              <Brain size={ICON_MD} style={{ color: 'var(--cc-accent)' }} />
              <span>
                <strong>Brain Lessons &amp; Repo Rules ({bestPracticesCount})</strong>
                <span className="ag-popover-sub">Inject studied patterns &amp; best practices</span>
              </span>
            </span>
            {includeBestPractices && <Check size={ICON_MD} style={{ color: 'var(--cc-accent)', flexShrink: 0 }} />}
          </button>

          {enabledPlugins.length > 0 && (
            <>
              <div className="ag-popover-head" style={{ marginTop: 6 }}>
                <span>Plugins ({activePluginsCount}/{enabledPlugins.length})</span>
              </div>
              {enabledPlugins.slice(0, 6).map((plg) => {
                const isOn = activePluginIds === null || activePluginIds.includes(plg.id);
                return (
                  <button
                    key={plg.id}
                    type="button"
                    className={`ag-popover-item ${isOn ? 'active' : ''}`}
                    onClick={() => onTogglePluginId?.(plg.id)}
                  >
                    <span className="ag-popover-item-left">
                      <Puzzle size={ICON_SM} />
                      <span>
                        <strong>{plg.name}</strong>
                        <span className="ag-popover-sub">{plg.capabilities.slice(0, 3).join(', ')}</span>
                      </span>
                    </span>
                    {isOn && <Check size={ICON_MD} style={{ color: 'var(--cc-accent)', flexShrink: 0 }} />}
                  </button>
                );
              })}
            </>
          )}

          {enabledMcps.length > 0 && (
            <>
              <div className="ag-popover-head" style={{ marginTop: 6 }}>
                <span>MCP Servers ({activeMcpsCount}/{enabledMcps.length})</span>
              </div>
              {enabledMcps.slice(0, 6).map((mcp) => {
                const isOn = activeMcpIds === null || activeMcpIds.includes(mcp.id);
                return (
                  <button
                    key={mcp.id}
                    type="button"
                    className={`ag-popover-item ${isOn ? 'active' : ''}`}
                    onClick={() => onToggleMcpId?.(mcp.id)}
                  >
                    <span className="ag-popover-item-left">
                      <Plug size={ICON_SM} />
                      <span>
                        <strong>{mcp.name}</strong>
                        <span className="ag-popover-sub">{mcp.transport} · {mcp.tools.length} tools</span>
                      </span>
                    </span>
                    {isOn && <Check size={ICON_MD} style={{ color: 'var(--cc-accent)', flexShrink: 0 }} />}
                  </button>
                );
              })}
            </>
          )}

          {approvedSkills.length > 0 && (
            <>
              <div className="ag-popover-head" style={{ marginTop: 6 }}>
                <span>Skills ({activeSkillsCount}/{approvedSkills.length})</span>
              </div>
              {approvedSkills.slice(0, 6).map((sk) => {
                const isOn = activeSkillSlugs === null || activeSkillSlugs.includes(sk.slug);
                return (
                  <button
                    key={sk.id}
                    type="button"
                    className={`ag-popover-item ${isOn ? 'active' : ''}`}
                    onClick={() => onToggleSkillSlug?.(sk.slug)}
                  >
                    <span className="ag-popover-item-left">
                      <Sparkles size={ICON_SM} />
                      <span>
                        <strong>{sk.name}</strong>
                        <span className="ag-popover-sub cc-mono">{sk.slug}</span>
                      </span>
                    </span>
                    {isOn && <Check size={ICON_MD} style={{ color: 'var(--cc-accent)', flexShrink: 0 }} />}
                  </button>
                );
              })}
            </>
          )}

          <div className="ag-popover-head" style={{ marginTop: 6 }}>
            <span>Customize</span>
          </div>
          {onOpenMarket && (
            <button
              type="button"
              className="ag-popover-item"
              onClick={() => {
                closePopover();
                onOpenMarket();
              }}
            >
              <span className="ag-popover-item-left">
                <Store size={ICON_SM} />
                <span><strong>Manage Plugins, MCP &amp; Skills</strong></span>
              </span>
            </button>
          )}
          {onOpenRepoStudy && (
            <button
              type="button"
              className="ag-popover-item"
              onClick={() => {
                closePopover();
                onOpenRepoStudy();
              }}
            >
              <span className="ag-popover-item-left">
                <BookOpen size={ICON_SM} />
                <span><strong>Study Repo &amp; Edit Brain Rules</strong></span>
              </span>
            </button>
          )}
        </AnchoredMenu>
      )}

      {/* Herdr CLI Picker Popover: installed engines first, the rest with the reason they cannot run */}
      {popoverKind === 'cli' && (
        <AnchoredMenu anchor={openPopover?.anchor ?? null} onClose={closePopover} label="Select Herdr CLI engine" className="ag-popover-tall kp-popover-responsive">
          <div className="ag-popover-head">
            <span>CLI Runtime ({cliGroups.installed.length} installed)</span>
            <span className="cc-mono">Execution</span>
          </div>
          {cliGroups.installed.length === 0 && (
            <div className="ag-popover-sub" style={{ padding: '0 8px 6px' }}>
              No CLI is installed on this machine yet. Install one from its own site, then reopen this menu.
            </div>
          )}
          {cliGroups.installed.map((cli) => {
            const active = cli.id === dockCliId;
            return (
              <button
                key={cli.id}
                type="button"
                className={`ag-popover-item ${active ? 'active' : ''}`}
                onClick={() => {
                  selectCli(cli.id);
                  closePopover();
                }}
              >
                <span className="ag-popover-item-left">
                  <Terminal size={ICON_MD} />
                  <span>
                    <strong className="cc-mono" style={{ fontSize: 12 }}>{cli.name}</strong>
                    <span className="ag-popover-sub">
                      {cli.supportsSessionResume ? 'Session Resume' : 'Terminal'} · {cliStateLabel(cli)}
                    </span>
                  </span>
                </span>
                {active && <Check size={ICON_MD} style={{ color: 'var(--cc-accent)', flexShrink: 0 }} />}
              </button>
            );
          })}
          {cliGroups.unavailable.length > 0 && (
            <>
              <div className="ag-popover-head" style={{ marginTop: 6 }}>
                <span>Other CLIs ({cliGroups.unavailable.length})</span>
                <span className="cc-mono">not installed</span>
              </div>
              {cliGroups.unavailable.map((cli) => {
                const active = cli.id === dockCliId;
                return (
                  <button
                    key={cli.id}
                    type="button"
                    className={`ag-popover-item ${active ? 'active' : ''}`}
                    disabled
                    aria-disabled="true"
                    title={cliUnavailableReason(cli)}
                    style={{ opacity: 0.55, cursor: 'not-allowed' }}
                  >
                    <span className="ag-popover-item-left">
                      <Terminal size={ICON_MD} />
                      <span>
                        <strong className="cc-mono" style={{ fontSize: 12 }}>{cli.name}</strong>
                        <span className="ag-popover-sub">
                          {cli.supportsSessionResume ? 'Session Resume' : 'Terminal'} · Not installed · {cli.binary}
                        </span>
                      </span>
                    </span>
                    {active && <Check size={ICON_MD} style={{ color: 'var(--cc-text-3)', flexShrink: 0 }} />}
                  </button>
                );
              })}
            </>
          )}
        </AnchoredMenu>
      )}

      {/* Unified Agent & Specialist Vertical Picker Popover */}
      {(popoverKind === 'vertical' || popoverKind === 'agent') && (
        <AnchoredMenu anchor={openPopover?.anchor ?? null} onClose={closePopover} label="Select agent or specialist" className="ag-popover-tall kp-popover-responsive">
          {agents.length > 0 && onChangeAgentId && (
            <>
              <div className="ag-popover-head">
                <span>Custom Agents ({agents.length})</span>
                {onOpenAgentStudio && (
                  <button
                    type="button"
                    className="kp-ag-subtle-btn"
                    onClick={() => {
                      closePopover();
                      onOpenAgentStudio('agent');
                    }}
                  >
                    + New
                  </button>
                )}
              </div>
              <button
                type="button"
                className={`ag-popover-item ${!selectedAgentId ? 'active' : ''}`}
                onClick={() => {
                  onChangeAgentId('');
                  closePopover();
                }}
              >
                <span className="ag-popover-item-left">
                  <Sparkles size={ICON_MD} />
                  <span>
                    <strong>Auto Specialist Routing</strong>
                    <span className="ag-popover-sub">Route automatically by vertical &amp; Brain rules</span>
                  </span>
                </span>
                {!selectedAgentId && <Check size={ICON_MD} style={{ color: 'var(--cc-accent)', flexShrink: 0 }} />}
              </button>
              {[...agents].sort((x, y) => x.name.localeCompare(y.name)).map((agent) => {
                const active = agent.id === selectedAgentId;
                return (
                  <button
                    key={agent.id}
                    type="button"
                    className={`ag-popover-item ${active ? 'active' : ''}`}
                    onClick={() => {
                      onChangeAgentId(agent.id);
                      if (agent.assignedVerticalIds[0]) onChangeVerticalId(agent.assignedVerticalIds[0]);
                      closePopover();
                    }}
                  >
                    <span className="ag-popover-item-left">
                      <Bot size={ICON_MD} style={{ color: 'var(--cc-accent)' }} />
                      <span>
                        <strong>{agent.name}</strong>
                        <span className="ag-popover-sub">
                          {agent.model || 'auto'} · {agent.assignedSkillSlugs?.length ?? 0} skills · {agent.assignedPluginIds?.length ?? 0} plugins
                        </span>
                      </span>
                    </span>
                    {active && <Check size={ICON_MD} style={{ color: 'var(--cc-accent)', flexShrink: 0 }} />}
                  </button>
                );
              })}
            </>
          )}

          <div className="ag-popover-head" style={{ marginTop: agents.length > 0 ? 6 : 0 }}>
            <span>Main Agent · specialist verticals ({verticals.length})</span>
          </div>
          <button
            type="button"
            className={`ag-popover-item ${!selectedAgentId && !selectedVerticalId ? 'active' : ''}`}
            onClick={() => {
              onChangeAgentId?.('');
              onChangeVerticalId('');
              closePopover();
            }}
          >
            <span className="ag-popover-item-left">
              <Sparkles size={ICON_MD} />
              <span>
                <strong>Orchestrator</strong>
                <span className="ag-popover-sub">Plans the work and uses the app for you</span>
              </span>
            </span>
          </button>
          {[...verticals].sort((x, y) => x.name.localeCompare(y.name)).map((v) => {
            const active = !selectedAgentId && v.id === selectedVerticalId;
            const boundCli = herdrCatalog.find((c) => c.id === verticalCliBindings[v.id])?.name || 'Claude Code';
            return (
              <button
                key={v.id}
                type="button"
                className={`ag-popover-item ${active ? 'active' : ''}`}
                onClick={() => {
                  onChangeAgentId?.('');
                  onChangeVerticalId(v.id);
                  closePopover();
                }}
              >
                <span className="ag-popover-item-left">
                  <Layers size={ICON_MD} />
                  <span>
                    <strong>
                      <span className="cc-mono" style={{ color: 'var(--cc-accent)', marginRight: 6 }}>
                        {v.code}
                      </span>
                      {v.name}
                    </strong>
                    <span className="ag-popover-sub">CLI: {boundCli}</span>
                  </span>
                </span>
                {active && <Check size={ICON_MD} style={{ color: 'var(--cc-accent)', flexShrink: 0 }} />}
              </button>
            );
          })}
        </AnchoredMenu>
      )}

      {attachments.length > 0 && (
        <div className="kp-ag-attach-row" style={{ padding: '0 4px 6px' }}>
          {attachments.map((att, idx) => (
            <span key={`${att.name}-${idx}`} className="kp-ag-attach-chip">
              <Paperclip size={ICON_SM} />
              <span className="kp-ag-truncate" style={{ maxWidth: 150 }}>{att.name}</span>
              <button
                type="button"
                className="kp-ag-attach-remove"
                aria-label={`Remove ${att.name}`}
                onClick={() => onChangeAttachments?.(attachments.filter((_, i) => i !== idx))}
              >
                <X size={ICON_SM} />
              </button>
            </span>
          ))}
        </div>
      )}

      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept="image/*,.ts,.tsx,.js,.jsx,.json,.md,.py,.go,.rs,.css,.html,.txt,.yml,.yaml"
        style={{ display: 'none' }}
        onChange={(e) => {
          if (e.target.files?.length) readFilesToAttachments(e.target.files);
          e.target.value = '';
        }}
      />

      {activeSlashMode && (
        <div className={`kp-ag-composer-mode-banner is-${activeSlashMode.kind}`} role="status">
          <span className="kp-ag-composer-mode-ico">
            {activeSlashMode.kind === 'swarm' ? (
              <Network size={ICON_SM} aria-hidden="true" />
            ) : activeSlashMode.kind === 'browser' ? (
              <Globe size={ICON_SM} aria-hidden="true" />
            ) : (
              <MessageSquare size={ICON_SM} aria-hidden="true" />
            )}
          </span>
          <strong>{activeSlashMode.title}</strong>
          <span className="kp-ag-composer-mode-sub">{activeSlashMode.subtitle}</span>
        </div>
      )}

      <textarea
        ref={textareaRef}
        aria-label="Ask anything"
        className={`ag-composer-textarea ${compact ? 'compact' : ''}`}
        rows={compact ? 2 : 3}
        placeholder={
          composerMode === 'planning'
            ? 'Ask anything, @ to mention agents or files, / for workflows…'
            : 'Run a direct task in this project…'
        }
        value={dockPrompt}
        onChange={(e) => {
          onChangePrompt(e.target.value);
          setDismissedTrigger(null);
        }}
        onPaste={handlePaste}
        onKeyDown={handleKeyDown}
      />

      {/* Single Clean Antigravity Composer Action Bar */}
      <div className="kp-ag-composer-bar">
        <div className="kp-ag-composer-left">
          <button
            type="button"
            className={`kp-ag-control-btn ${popoverKind === 'quick' ? 'active' : ''}`}
            aria-label="Add context or actions"
            aria-expanded={popoverKind === 'quick'}
            title="Attach files, mention context, study repo, or create agent"
            onClick={(event) => togglePopover('quick', event.currentTarget)}
          >
            <Plus size={ICON_MD} aria-hidden="true" />
          </button>

          <button
            type="button"
            className={`kp-ag-control-btn ${popoverKind === 'mode' ? 'active' : ''}`}
            aria-label="Execution mode"
            aria-expanded={popoverKind === 'mode'}
            onClick={(event) => togglePopover('mode', event.currentTarget)}
          >
            <span>{composerMode === 'planning' ? 'Plan' : 'Fast'}</span>
            <ChevronDown size={ICON_SM} aria-hidden="true" />
          </button>

          <button
            type="button"
            className={`kp-ag-control-btn ${popoverKind === 'model' ? 'active' : ''}`}
            aria-label="Dynamic AI model"
            aria-expanded={popoverKind === 'model'}
            title={
              modelFallsBack
                ? `${activeModel?.label} has no key configured. Add it in Settings → Models & Keys; without it this model cannot answer.`
                : undefined
            }
            onClick={(event) => togglePopover('model', event.currentTarget)}
          >
            <Cpu size={ICON_MD} aria-hidden="true" />
            <span className="ag-picker-truncate">
              {activeModel?.label || 'Auto (Bench)'}
              {modelFallsBack ? ' · no key' : ''}
            </span>
            <ChevronDown size={ICON_SM} aria-hidden="true" />
          </button>

          <button
            type="button"
            className={`kp-ag-control-btn ${popoverKind === 'permissions' ? 'active' : ''}`}
            aria-label="Execution permissions"
            aria-expanded={popoverKind === 'permissions'}
            title={`Permissions: ${activePermission.label}`}
            onClick={(event) => togglePopover('permissions', event.currentTarget)}
          >
            <ShieldCheck size={ICON_MD} aria-hidden="true" />
            <span className="ag-picker-truncate">{activePermission.shortLabel}</span>
            <ChevronDown size={ICON_SM} aria-hidden="true" />
          </button>

          <button
            type="button"
            className={`kp-ag-control-btn ${popoverKind === 'vertical' || popoverKind === 'agent' ? 'active' : ''}`}
            aria-label="Main agent"
            aria-expanded={popoverKind === 'vertical' || popoverKind === 'agent'}
            onClick={(event) => togglePopover('vertical', event.currentTarget)}
          >
            <Bot size={ICON_MD} aria-hidden="true" />
            <span className="ag-picker-truncate">
              {selectedAgent?.name ?? verticals.find((v) => v.id === selectedVerticalId)?.name ?? 'Orchestrator'}
            </span>
            <ChevronDown size={ICON_SM} aria-hidden="true" />
          </button>
        </div>

        <div className="kp-ag-composer-right">
          {speechCtor && (
            <button
              type="button"
              className={`kp-ag-control-btn ${listening ? 'active' : ''}`}
              aria-pressed={listening}
              aria-label={listening ? 'Stop voice dictation' : 'Voice dictation'}
              title={listening ? 'Stop voice dictation' : 'Voice dictation'}
              onClick={toggleVoiceDictation}
            >
              {listening ? (
                <MicOff size={ICON_MD} style={{ color: 'var(--cc-danger)' }} aria-hidden="true" />
              ) : (
                <Mic size={ICON_MD} aria-hidden="true" />
              )}
            </button>
          )}

          {streaming && onStopStream ? (
            <button
              type="button"
              className="kp-ag-send-round is-stop"
              aria-label="Stop response"
              title="Stop response"
              onClick={onStopStream}
            >
              <Square size={ICON_MD} aria-hidden="true" />
            </button>
          ) : (
            <button
              type="submit"
              className="kp-ag-send-round"
              disabled={busy || !canManage || !dockPrompt.trim()}
              aria-label="Send message"
              title="Send message (Ctrl+Enter)"
            >
              <ArrowUp size={ICON_LG} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </form>
  );
}
