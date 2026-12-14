import { useEffect, useMemo, useState, type ReactElement } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Bot,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Code2,
  Folder,
  FolderOpen,
  GitFork,
  LayoutGrid,
  ListChecks,
  ListFilter,
  MessageSquare,
  MoreVertical,
  Network,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Pin,
  Plus,
  Search,
  Settings,
  Terminal,
  Trash2,
  X,
  Columns3,
} from 'lucide-react';
import type {
  Agent,
  AgentRun,
  EngineeringVertical,
  HerdrCliProfile,
  HerdrSession,
  Project,
  Repository,
  Task,
  UserPublic,
} from '../../../../shared/commandCenter';
import { KeplerMarkSmall } from '../KeplerBrand';
import {
  formatRelativeTime,
  type WorkspaceGroup,
  type WorkspaceMissionItem,
} from '../agentManagerHelpers';
import type { AutCirThemeDefinition } from '../themes';
import type { LeftNavGroupKey } from '../workspaceLayout';
import type { AgentStudioMode } from './AgentVerticalizerModal';
import type { SettingsHubTab } from '../views/SettingsHubView';
import { conversationMenuAnchor, type MenuAnchor } from '../menuAnchor';

export interface KeplerLeftSidebarProps {
  open: boolean;
  width: number;
  activeView: string;
  centerMode: string;
  settingsTab?: string;
  /** True while the Agents hub (studio, roster, runs, CLIs) is open inside Plugins. */
  orchestratorOpen?: boolean;
  organizationName: string;
  currentUser: UserPublic;
  userInitials: string;
  activeTheme: AutCirThemeDefinition;
  projects: Project[];
  repositories: Repository[];
  focusedProjectId: string | null;
  primaryRepo: Repository | null;
  branchName: string;
  collapsedGroups: Record<LeftNavGroupKey, boolean>;
  sidebarFilter: string;
  workspaceGroups: WorkspaceGroup[];
  filteredVerticals: EngineeringVertical[];
  verticalCliBindings: Record<string, string>;
  herdrCatalog: HerdrCliProfile[];
  herdrSessions: HerdrSession[];
  agents: Agent[];
  tasks: Task[];
  runs: AgentRun[];
  skillsCount: number;
  attentionCount: number;
  selectedVerticalId: string;
  activeWorkflowId?: string | null;
  activePlanId?: string | null;
  activeStreamSessionId?: string | null;
  selectedSessionId?: string | null;
  busy: boolean;
  canGovern: boolean;
  canManage: boolean;
  workflowsOpened: boolean;
  canGoBack?: boolean;
  canGoForward?: boolean;
  onGoBack?: () => void;
  onGoForward?: () => void;
  setExplorerHost: (el: HTMLDivElement | null) => void;
  setWorkflowLibraryHost: (el: HTMLDivElement | null) => void;
  onCollapse: () => void;
  onExpand?: () => void;
  onSelectProject: (projectId: string | null) => void;
  onToggleGroup: (group: LeftNavGroupKey) => void;
  onSidebarFilterChange: (value: string) => void;
  onNavigateView: (view: string, tab?: string) => void;
  onSetCenterMode: (mode: 'agent_thread' | 'editor' | 'workflows' | 'automations' | 'plugins' | 'board') => void;
  onStartNewMission: (projectId?: string, repositoryId?: string) => void;
  onOpenMission: (kind: 'workflow' | 'plan' | 'chat', id: string) => void;
  onFocusSession: (session: HerdrSession) => void;
  onOpenProjectSpace: (projectId: string) => void;
  onSelectVertical: (verticalId: string) => void;
  onBindVerticalCli: (verticalId: string, cliId: string) => void;
  onQuickLaunchVertical: (vertical: EngineeringVertical) => void;
  onQuickLaunchAgent?: (agent: Agent) => void;
  onSpawnSquad?: () => void;
  onOpenAgentStudio: (mode: AgentStudioMode) => void;
  onOpenWorkspaceOnboarding?: () => void;
  onOpenSettingsDialog?: (tab?: SettingsHubTab) => void;
  pinnedSessionIds?: Set<string>;
  onRenameConversation?: (sessionId: string, newTitle: string) => Promise<void>;
  onPinConversation?: (sessionId: string, pinned: boolean) => Promise<void>;
  onForkConversation?: (sessionId: string, title: string) => Promise<void>;
  onDeleteConversation?: (sessionId: string) => Promise<void>;
  onLogout?: () => void;
}

export function KeplerLeftSidebar({
  open,
  width,
  activeView,
  centerMode,
  orchestratorOpen = false,
  organizationName,
  focusedProjectId,
  collapsedGroups,
  sidebarFilter,
  workspaceGroups,
  herdrSessions,
  attentionCount,
  activeWorkflowId,
  activePlanId,
  activeStreamSessionId,
  selectedSessionId,
  workflowsOpened,
  canGoBack = false,
  canGoForward = false,
  onGoBack,
  onGoForward,
  setExplorerHost,
  setWorkflowLibraryHost,
  onCollapse,
  onExpand,
  onSelectProject,
  onToggleGroup,
  onSidebarFilterChange,
  onNavigateView,
  onSetCenterMode,
  onStartNewMission,
  onOpenMission,
  onFocusSession,
  onOpenProjectSpace,
  onOpenWorkspaceOnboarding,
  onOpenSettingsDialog,
  pinnedSessionIds,
  onRenameConversation,
  onPinConversation,
  onForkConversation,
  onDeleteConversation,
}: KeplerLeftSidebarProps): ReactElement {
  const [collapsedWorkspaces, setCollapsedWorkspaces] = useState<Record<string, boolean>>({});
  const [showAllConversations, setShowAllConversations] = useState(false);
  const [showSearch, setShowSearch] = useState(false);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [menuAnchor, setMenuAnchor] = useState<MenuAnchor | null>(null);

  const activeSessions = useMemo(
    () => herdrSessions.filter((s) => s.state !== 'stopped'),
    [herdrSessions],
  );

  // Deduplicated pinned conversations
  const pinnedItems = useMemo(() => {
    if (!pinnedSessionIds || pinnedSessionIds.size === 0) return [];
    const seen = new Set<string>();
    const list: WorkspaceMissionItem[] = [];
    for (const g of workspaceGroups) {
      for (const m of g.missions) {
        if (m.kind === 'chat' && pinnedSessionIds.has(m.id) && !seen.has(m.id)) {
          seen.add(m.id);
          list.push(m);
        }
      }
    }
    return list;
  }, [workspaceGroups, pinnedSessionIds]);

  // Flat chronologically sorted conversations (like Antigravity's clean Conversations list)
  const flatConversations = useMemo(() => {
    const seen = new Set<string>();
    const list: WorkspaceMissionItem[] = [];
    for (const g of workspaceGroups) {
      for (const m of g.missions) {
        if (m.kind === 'chat' && pinnedSessionIds?.has(m.id)) continue;
        const key = `${m.kind}:${m.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        list.push(m);
      }
    }
    return list.sort((a, b) => Date.parse(b.timestamp || '0') - Date.parse(a.timestamp || '0'));
  }, [workspaceGroups, pinnedSessionIds]);

  const visibleConversations = showAllConversations
    ? flatConversations
    : flatConversations.slice(0, 10);

  const isNavActive = (id: string): boolean => {
    if (id === 'brain') return activeView === 'brain';
    if (id === 'orchestrator') return centerMode !== 'board' && (activeView === 'mission_control' || centerMode === 'agent_thread');
    if (id === 'agents') return activeView === 'agents' || centerMode === 'agents' || orchestratorOpen;
    if (id === 'board') return centerMode === 'board';
    if (id === 'automations') {
      return centerMode === 'automations' || centerMode === 'workflows' || activeView === 'automations';
    }
    if (id === 'plugins') {
      return !orchestratorOpen && (centerMode === 'plugins' || activeView === 'plugins');
    }
    if (id === 'editor') return centerMode === 'editor';
    if (id === 'projects') return activeView === 'projects';
    if (id === 'settings') return activeView === 'settings';
    return activeView === id;
  };

  useEffect(() => {
    if (!openMenuId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpenMenuId(null);
      }
    };
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target?.closest('.kp-conv-popover') && !target?.closest('.kp-conv-menu-btn')) {
        setOpenMenuId(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('mousedown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('mousedown', onPointerDown);
    };
  }, [openMenuId]);

  function openSettings(tab?: SettingsHubTab): void {
    if (onOpenSettingsDialog) {
      onOpenSettingsDialog(tab);
    } else {
      onNavigateView('settings', tab);
    }
  }

  function renderConversationRow(item: WorkspaceMissionItem, prefix = 'conv'): ReactElement {
    const isCurrent =
      (item.kind === 'workflow' && activeWorkflowId === item.id) ||
      (item.kind === 'plan' && activePlanId === item.id) ||
      (item.kind === 'chat' && activeStreamSessionId === item.id);
    const isPinned = item.kind === 'chat' && Boolean(pinnedSessionIds?.has(item.id));
    const isRenaming = item.kind === 'chat' && renamingId === item.id;
    const menuKey = `${prefix}-${item.id}`;
    const menuOpen = openMenuId === menuKey;

    if (isRenaming) {
      return (
        <form
          key={`${prefix}-${item.kind}-${item.id}`}
          className="kp-ag-conv-rename"
          onSubmit={async (e) => {
            e.preventDefault();
            const next = renameDraft.trim();
            if (next && onRenameConversation) {
              await onRenameConversation(item.id, next);
            }
            setRenamingId(null);
          }}
        >
          <input
            aria-label="Conversation title"
            className="cc-input"
            style={{ fontSize: 12, padding: '0 8px', flex: 1 }}
            value={renameDraft}
            onChange={(e) => setRenameDraft(e.target.value)}
            autoFocus
          />
          <button type="submit" className="kp-ag-head-icon" aria-label="Save title">
            <Check size={13} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="kp-ag-head-icon"
            aria-label="Cancel rename"
            onClick={() => setRenamingId(null)}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </form>
      );
    }

    return (
      <div
        key={`${prefix}-${item.kind}-${item.id}`}
        className={`kp-conv-row-wrap ${isCurrent ? 'active' : ''}${menuOpen ? ' menu-open' : ''}`}
      >
        <button
          type="button"
          className={`kp-ag-conv-row kp-conv-item ${isCurrent ? 'active' : ''}`}
          onClick={() => {
            setOpenMenuId(null);
            onOpenMission(item.kind, item.id);
          }}
          title={item.title}
        >
          {item.kind === 'chat' ? (
            <MessageSquare size={12} aria-hidden="true" style={{ flexShrink: 0, opacity: isCurrent ? 1 : 0.6 }} />
          ) : item.kind === 'workflow' ? (
            <Clock size={12} aria-hidden="true" style={{ flexShrink: 0, opacity: isCurrent ? 1 : 0.6 }} />
          ) : (
            <ListChecks size={12} aria-hidden="true" style={{ flexShrink: 0, opacity: isCurrent ? 1 : 0.6 }} />
          )}
          <span className="kp-ag-truncate">{item.title}</span>
          <span className="kp-ag-conv-meta cc-num">{formatRelativeTime(item.timestamp)}</span>
        </button>

        {item.kind === 'chat' && (
          <>
            <button
              type="button"
              className="kp-conv-menu-btn"
              aria-label={`Actions for ${item.title}`}
              aria-expanded={menuOpen}
              onClick={(e) => {
                const next = openMenuId === menuKey ? null : menuKey;
                setOpenMenuId(next);
                setMenuAnchor(next ? conversationMenuAnchor(e.currentTarget) : null);
              }}
            >
              <MoreVertical size={13} aria-hidden="true" />
            </button>
            {menuOpen && (
              <div
                className="kp-conv-popover"
                role="menu"
                data-placement={menuAnchor?.placement ?? 'below'}
                style={
                  menuAnchor
                    ? { position: 'fixed', top: menuAnchor.top, left: menuAnchor.left, minWidth: menuAnchor.minWidth }
                    : undefined
                }
              >
                {onPinConversation && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setOpenMenuId(null);
                      void onPinConversation(item.id, !isPinned);
                    }}
                  >
                    <Pin size={13} aria-hidden="true" />
                    <span>{isPinned ? 'Unpin' : 'Pin'}</span>
                  </button>
                )}
                {onRenameConversation && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setOpenMenuId(null);
                      setRenamingId(item.id);
                      setRenameDraft(item.title);
                    }}
                  >
                    <Pencil size={13} aria-hidden="true" />
                    <span>Rename</span>
                  </button>
                )}
                {onForkConversation && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setOpenMenuId(null);
                      void onForkConversation(item.id, `${item.title} (Fork)`);
                    }}
                  >
                    <GitFork size={13} aria-hidden="true" />
                    <span>Fork</span>
                  </button>
                )}
                {onDeleteConversation && (
                  <button
                    type="button"
                    role="menuitem"
                    className="danger"
                    onClick={() => {
                      setOpenMenuId(null);
                      void onDeleteConversation(item.id);
                    }}
                  >
                    <Trash2 size={13} aria-hidden="true" />
                    <span>Delete</span>
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </div>
    );
  }

  // Collapsed desktop icon rail (56px)
  if (!open) {
    return (
      <aside className="kp-left is-rail" aria-label="Primary navigation rail">
        <div className="kp-left-head">
          <button
            type="button"
            className="ag-icon-btn kp-touch-btn"
            onClick={() => (onExpand ? onExpand() : onCollapse())}
            aria-label="Expand sidebar"
            title="Expand sidebar (Ctrl+B)"
          >
            <PanelLeftOpen size={16} aria-hidden="true" />
          </button>
        </div>

        <nav className="kp-nav-primary" aria-label="Primary destinations">
          <button
            type="button"
            className={`kp-nav-item ${isNavActive('brain') ? 'active' : ''}`}
            onClick={() => onNavigateView('brain')}
            aria-label="Central Brain"
            title="Central Brain"
          >
            <Brain size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={`kp-nav-item ${isNavActive('board') ? 'active' : ''}`}
            onClick={() => onSetCenterMode('board')}
            aria-label="Board"
            title="Board"
          >
            <Columns3 size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={`kp-nav-item ${isNavActive('automations') ? 'active' : ''}`}
            onClick={() => onSetCenterMode('automations')}
            aria-label="Automations"
            title="Automations"
          >
            <Clock size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={`kp-nav-item ${isNavActive('plugins') ? 'active' : ''}`}
            onClick={() => onSetCenterMode('plugins')}
            aria-label="Plugins & Customizations"
            title="Plugins & Customizations"
          >
            <LayoutGrid size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={`kp-nav-item ${isNavActive('orchestrator') ? 'active' : ''}`}
            onClick={() => onNavigateView('orchestrator')}
            aria-label="Orchestrator chat"
            title="Orchestrator chat"
          >
            <Network size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={`kp-nav-item ${isNavActive('agents') ? 'active' : ''}`}
            onClick={() => onNavigateView('agents', 'agents')}
            aria-label="Agents"
            title="Agents: roster, project teams, runs, CLIs"
          >
            <Bot size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={`kp-nav-item ${isNavActive('editor') ? 'active' : ''}`}
            onClick={() => onSetCenterMode('editor')}
            aria-label="Workspace Editor"
            title="Workspace Editor"
          >
            <Code2 size={16} aria-hidden="true" />
          </button>
        </nav>

        <div className="kp-left-footer" style={{ marginTop: 'auto' }}>
          <button
            type="button"
            className={`kp-nav-item ${isNavActive('settings') ? 'active' : ''}`}
            onClick={() => openSettings()}
            aria-label="Settings"
            title="Settings"
          >
            <Settings size={16} aria-hidden="true" />
          </button>
        </div>
      </aside>
    );
  }

  return (
    <aside
      className="kp-left kp-ag-left open"
      style={{ width }}
      aria-label="Primary navigation"
    >
      {/* 1. Antigravity Header Toolbar: Mark + Collapse + Back / Forward + Filter Search */}
      <div className="kp-left-head kp-ag-left-head">
        <div className="kp-ag-left-toolbar">
          <button
            type="button"
            className="kp-ag-logo-btn"
            onClick={() => onNavigateView('brain')}
            title={`Kepler · ${organizationName} · Central Brain`}
            aria-label="Kepler Central Brain"
          >
            <KeplerMarkSmall size={18} />
          </button>

          <button
            type="button"
            className="ag-icon-btn kp-ag-tool-icon"
            onClick={onCollapse}
            aria-label="Collapse sidebar"
            title="Collapse sidebar (Ctrl+B)"
          >
            <PanelLeftClose size={15} aria-hidden="true" />
          </button>

          <button
            type="button"
            className="ag-icon-btn kp-ag-tool-icon"
            disabled={!canGoBack}
            onClick={() => onGoBack?.()}
            aria-label="Navigate back"
            title="Back"
          >
            <ArrowLeft size={14} aria-hidden="true" />
          </button>

          <button
            type="button"
            className="ag-icon-btn kp-ag-tool-icon"
            disabled={!canGoForward}
            onClick={() => onGoForward?.()}
            aria-label="Navigate forward"
            title="Forward"
          >
            <ArrowRight size={14} aria-hidden="true" />
          </button>

          <button
            type="button"
            className={`ag-icon-btn kp-ag-tool-icon ${showSearch ? 'active' : ''}`}
            onClick={() => setShowSearch((v) => !v)}
            aria-label="Filter conversations"
            aria-pressed={showSearch}
            title="Filter conversations & projects"
          >
            <Search size={14} aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Editor File Explorer & Workflow Node Library Portals */}
      <div className="vdo-explorer-dock" ref={setExplorerHost} hidden={centerMode !== 'editor'} />
      {workflowsOpened && (
        <div
          className="ag-sidebar-scroll kepler-node-dock"
          hidden={centerMode !== 'workflows' && centerMode !== 'automations'}
          ref={setWorkflowLibraryHost}
        />
      )}

      {/* 2. Calm Antigravity Navigation */}
      <div className="kp-ag-left-scroll" hidden={centerMode === 'editor' || centerMode === 'workflows'}>
        {showSearch && (
          <div className="kp-ag-filter-wrap">
            <input
              aria-label="Filter conversations and workspaces"
              className="ag-search cc-input"
              placeholder="Filter conversations..."
              value={sidebarFilter}
              onChange={(e) => onSidebarFilterChange(e.target.value)}
              autoFocus
            />
          </div>
        )}

        {/* Brain is memory, the Orchestrator chat is where work is ordered, Agents is the roster. */}
        <nav className="kp-nav-primary kp-ag-nav-clean" aria-label="Primary navigation">
          <button
            type="button"
            className={`kp-ag-nav-row ${isNavActive('brain') ? 'active' : ''}`}
            onClick={() => onNavigateView('brain')}
            title="Central Brain: decisions, memory, plans and lessons"
          >
            <span className="kp-ag-nav-row-left">
              <Brain size={15} aria-hidden="true" />
              <span className="kp-ag-nav-row-label">Brain</span>
            </span>
          </button>

          <button
            type="button"
            className={`kp-ag-nav-row ${isNavActive('orchestrator') ? 'active' : ''}`}
            onClick={() => onNavigateView('orchestrator')}
            title="Orchestrator: talk to the main agent in the chat"
          >
            <span className="kp-ag-nav-row-left">
              <Network size={15} aria-hidden="true" />
              <span className="kp-ag-nav-row-label">Orchestrator</span>
            </span>
            {attentionCount > 0 && <span className="kp-ag-sidebar-meta cc-num">{attentionCount}</span>}
          </button>

          <button
            type="button"
            className={`kp-ag-nav-row ${isNavActive('agents') ? 'active' : ''}`}
            onClick={() => onNavigateView('agents', 'agents')}
            title="Agents: roster, project teams, runs, CLIs"
          >
            <span className="kp-ag-nav-row-left">
              <Bot size={15} aria-hidden="true" />
              <span className="kp-ag-nav-row-label">Agents</span>
            </span>
          </button>

          <button
            type="button"
            className={`kp-ag-nav-row ${isNavActive('board') ? 'active' : ''}`}
            onClick={() => onSetCenterMode('board')}
            title="Board: the tasks of every project and team"
          >
            <span className="kp-ag-nav-row-left">
              <Columns3 size={15} aria-hidden="true" />
              <span className="kp-ag-nav-row-label">Board</span>
            </span>
          </button>
        </nav>

        {/* Pinned Conversations (Clean typography, short relative time, zero status dots) */}
        {pinnedItems.length > 0 && (
          <section className="kp-ag-section" aria-label="Pinned conversations">
            <div className="kp-ag-section-head">
              <span className="kp-ag-section-label">Pinned</span>
              <button
                type="button"
                className={`kp-ag-head-icon ${showSearch ? 'active' : ''}`}
                title="Filter pinned & recent conversations"
                aria-label="Filter conversations"
                aria-pressed={showSearch}
                onClick={() => setShowSearch((v) => !v)}
              >
                <ListFilter size={13} aria-hidden="true" />
              </button>
            </div>
            <div className="kp-ag-tree">
              {pinnedItems.map((item) => renderConversationRow(item, 'pin'))}
            </div>
          </section>
        )}

        {/* Collapsible Projects Tree */}
        <section className="kp-ag-section" aria-label="Projects">
          <div className="kp-ag-section-head">
            <button
              type="button"
              className="kp-ag-section-toggle"
              aria-expanded={!collapsedGroups.workspace}
              onClick={() => onToggleGroup('workspace')}
            >
              <span>Projects</span>
              {collapsedGroups.workspace ? (
                <ChevronRight size={12} aria-hidden="true" />
              ) : (
                <ChevronDown size={12} aria-hidden="true" />
              )}
            </button>
            <button
              type="button"
              className="kp-ag-head-icon"
              title="Add, attach, or clone repository project"
              aria-label="Add project"
              onClick={() => (onOpenWorkspaceOnboarding ? onOpenWorkspaceOnboarding() : onNavigateView('projects'))}
            >
              <Plus size={14} aria-hidden="true" />
            </button>
          </div>

          {!collapsedGroups.workspace && (
            <div className="kp-ag-tree">
              {workspaceGroups.filter((g) => g.projectId || g.repositoryId).length === 0 ? (
                <button
                  type="button"
                  className="kp-ag-nav-row"
                  onClick={() => (onOpenWorkspaceOnboarding ? onOpenWorkspaceOnboarding() : onNavigateView('projects'))}
                >
                  <span className="kp-ag-nav-row-left">
                    <Plus size={14} aria-hidden="true" />
                    <span className="kp-ag-nav-row-label">Add project workspace</span>
                  </span>
                </button>
              ) : (
                workspaceGroups
                  .filter((g) => g.projectId || g.repositoryId)
                  .map((group) => {
                    const groupKey = group.projectId || group.id;
                    const isCollapsed = Boolean(collapsedWorkspaces[groupKey]);
                    const isFocused = Boolean(group.projectId && focusedProjectId === group.projectId);
                    const toggleWs = () =>
                      setCollapsedWorkspaces((prev) => ({ ...prev, [groupKey]: !prev[groupKey] }));

                    return (
                      <div key={group.id} className="kp-ag-ws-node">
                        <div className={`kp-ag-ws-row ${isFocused ? 'focused' : ''}`}>
                          <button
                            type="button"
                            className="kp-ag-ws-trigger"
                            onClick={() => {
                              if (group.projectId) {
                                onSelectProject(isFocused ? null : group.projectId);
                              }
                            }}
                            onDoubleClick={() => {
                              if (group.projectId) onOpenProjectSpace(group.projectId);
                            }}
                            title={`Focus project ${group.name} (double-click to open settings)`}
                          >
                            {isCollapsed ? (
                              <Folder size={13} aria-hidden="true" />
                            ) : (
                              <FolderOpen size={13} aria-hidden="true" />
                            )}
                            <span className="kp-ag-truncate">{group.name}</span>
                          </button>
                          <div className="kp-ag-ws-actions">
                            <button
                              type="button"
                              className="kp-ag-ws-plus"
                              title={`Open ${group.name} workspace details`}
                              aria-label={`Open ${group.name} workspace details`}
                              onClick={() => {
                                if (group.projectId) onOpenProjectSpace(group.projectId);
                                else toggleWs();
                              }}
                            >
                              <ChevronRight size={12} aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              className="kp-ag-ws-plus"
                              title={`New conversation in ${group.name}`}
                              aria-label={`New conversation in ${group.name}`}
                              onClick={() => onStartNewMission(group.projectId, group.repositoryId)}
                            >
                              <Plus size={13} aria-hidden="true" />
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })
              )}
            </div>
          )}
        </section>

        {/* Collapsible Conversations List */}
        <section className="kp-ag-section" aria-label="Conversations">
          <div className="kp-ag-section-head">
            <button
              type="button"
              className="kp-ag-section-toggle"
              aria-expanded={!collapsedGroups.conversations}
              onClick={() => onToggleGroup('conversations')}
            >
              <span>Conversations</span>
              {collapsedGroups.conversations ? (
                <ChevronRight size={12} aria-hidden="true" />
              ) : (
                <ChevronDown size={12} aria-hidden="true" />
              )}
            </button>
            <button
              type="button"
              className="kp-ag-head-icon"
              title="New conversation"
              aria-label="New conversation"
              onClick={() => onStartNewMission(focusedProjectId ?? undefined)}
            >
              <Plus size={14} aria-hidden="true" />
            </button>
          </div>

          {!collapsedGroups.conversations && (
            <div className="kp-ag-tree">
              {activeSessions.map((session) => (
                <button
                  key={`pane-${session.id}`}
                  type="button"
                  className={`kp-ag-conv-row kp-conv-item ${selectedSessionId === session.id ? 'active' : ''}`}
                  onClick={() => onFocusSession(session)}
                  title={`${session.title} (${session.cliName})`}
                >
                  <Terminal size={12} aria-hidden="true" style={{ color: 'var(--cc-accent)', flexShrink: 0 }} />
                  <span className="kp-ag-truncate">{session.title}</span>
                  <span className="kp-ag-conv-meta cc-mono">{session.cliName.split(' ')[0]}</span>
                </button>
              ))}

              {visibleConversations.map((item) => renderConversationRow(item, 'list'))}

              {flatConversations.length > 10 && (
                <button
                  type="button"
                  className="kp-ag-see-all"
                  onClick={() => setShowAllConversations((v) => !v)}
                >
                  {showAllConversations ? 'Show less' : `Show more (${flatConversations.length - 10})`}
                </button>
              )}

              {activeSessions.length === 0 && flatConversations.length === 0 && (
                <div className="kp-ag-ws-empty">No conversations yet</div>
              )}
            </div>
          )}
        </section>

        {/* Secondary: scheduling and configuration, not the centre of the product. */}
        <section className="kp-ag-section" aria-label="System">
          <div className="kp-ag-section-head">
            <span className="kp-ag-section-label">System</span>
          </div>
          <div className="kp-ag-tree">
            <button
              type="button"
              className={`kp-ag-nav-row ${isNavActive('automations') ? 'active' : ''}`}
              onClick={() => onSetCenterMode('automations')}
            >
              <span className="kp-ag-nav-row-left">
                <Clock size={14} aria-hidden="true" />
                <span className="kp-ag-nav-row-label">Automations</span>
              </span>
              {attentionCount > 0 && <span className="kp-ag-sidebar-meta cc-num">{attentionCount}</span>}
            </button>
            <button
              type="button"
              className={`kp-ag-nav-row ${isNavActive('plugins') ? 'active' : ''}`}
              onClick={() => onSetCenterMode('plugins')}
            >
              <span className="kp-ag-nav-row-left">
                <LayoutGrid size={14} aria-hidden="true" />
                <span className="kp-ag-nav-row-label">Plugins</span>
              </span>
            </button>
          </div>
        </section>
      </div>

      {/* 3. Single Pinned Bottom Settings Row (matching Antigravity) */}
      <div className="kp-ag-bottom-stack kp-ag-single-footer" hidden={centerMode === 'editor' || centerMode === 'workflows'}>
        <button
          type="button"
          className={`kp-ag-nav-row ${isNavActive('settings') ? 'active' : ''}`}
          onClick={() => openSettings()}
        >
          <span className="kp-ag-nav-row-left">
            <Settings size={15} aria-hidden="true" />
            <span className="kp-ag-nav-row-label">Settings</span>
          </span>
        </button>
      </div>
    </aside>
  );
}
