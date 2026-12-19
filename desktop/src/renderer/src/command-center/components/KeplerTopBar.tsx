import { useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Code2,
  FileText,
  Globe2,
  MoreVertical,
  Palette,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Plus,
  Puzzle,
  Search,
  Terminal,
} from 'lucide-react';
import { KeplerMarkSmall } from '../KeplerBrand';

export interface KeplerTopBarProps {
  /** Project, team and agent switcher. */
  context?: ReactNode;
  leftOpen: boolean;
  rightOpen: boolean;
  terminalOpen: boolean;
  browserOpen: boolean;
  centerMode: string;
  title?: string;
  subtitle?: string;
  activePtyCount: number;
  canGoBack?: boolean;
  canGoForward?: boolean;
  onGoBack?: () => void;
  onGoForward?: () => void;
  onNewConversation?: () => void;
  onOpenReview?: () => void;
  onExpandLeft: () => void;
  onToggleRight: () => void;
  onToggleTerminal: () => void;
  /** Cycles the workspace theme to the next one. Absent hides the button. */
  onCycleTheme?: () => void;
  onToggleBrowser: () => void;
  onOpenPalette: () => void;
  onSetCenterMode: (mode: 'agent_thread' | 'editor' | 'workflows' | 'automations' | 'plugins') => void;
}

export function KeplerTopBar({
  context,
  leftOpen,
  rightOpen,
  terminalOpen,
  browserOpen,
  centerMode,
  title,
  subtitle,
  activePtyCount,
  canGoBack = false,
  canGoForward = false,
  onGoBack,
  onGoForward,
  onNewConversation,
  onOpenReview,
  onExpandLeft,
  onToggleRight,
  onToggleTerminal,
  onCycleTheme,
  onToggleBrowser,
  onOpenPalette,
  onSetCenterMode,
}: KeplerTopBarProps): ReactElement {
  const showBreadcrumbTitle = centerMode === 'agent_thread' || centerMode === 'editor';
  const [threadMenuOpen, setThreadMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!threadMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setThreadMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    return () => window.removeEventListener('mousedown', onPointerDown);
  }, [threadMenuOpen]);

  return (
    <header className="kp-topbar kp-ag-topbar">
      <div className="kp-topbar-left">
        {!leftOpen && (
          <div className="kp-ag-topbar-nav">
            <KeplerMarkSmall size={19} className="kp-ag-topbar-brand" />
            <button
              type="button"
              className="ag-icon-btn kp-topbar-btn"
              onClick={onExpandLeft}
              aria-label="Expand left sidebar"
              title="Show sidebar (Ctrl+B)"
            >
              <PanelLeftOpen size={15} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="ag-icon-btn kp-topbar-btn"
              onClick={onGoBack}
              disabled={!canGoBack}
              aria-label="Back"
              title="Back"
            >
              <ArrowLeft size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="ag-icon-btn kp-topbar-btn"
              onClick={onGoForward}
              disabled={!canGoForward}
              aria-label="Forward"
              title="Forward"
            >
              <ArrowRight size={14} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="ag-icon-btn kp-topbar-btn"
              onClick={onOpenPalette}
              aria-label="Search commands, projects, and conversations"
              title="Search / Command Palette (Ctrl+K)"
            >
              <Search size={14} aria-hidden="true" />
            </button>
          </div>
        )}

        {context}

        {centerMode === 'editor' && (
          <button
            type="button"
            className="kp-ag-back-btn kp-topbar-btn"
            onClick={() => onSetCenterMode('agent_thread')}
            title="Back to Conversations"
          >
            <ArrowLeft size={14} aria-hidden="true" />
            <span className="kp-topbar-label-hide-sm">Conversations</span>
          </button>
        )}

        {showBreadcrumbTitle && (
          <div className="kp-ag-topbar-title-wrap" ref={menuRef}>
            <span className="kp-ag-topbar-title">{title || 'New conversation'}</span>
            {subtitle && <span className="kp-ag-topbar-sub kp-hide-md">{subtitle}</span>}

            {centerMode === 'agent_thread' && (
              <>
                <div style={{ position: 'relative', display: 'inline-flex' }}>
                  <button
                    type="button"
                    className={`ag-icon-btn kp-topbar-btn ${threadMenuOpen ? 'active' : ''}`}
                    aria-label="Conversation actions"
                    aria-expanded={threadMenuOpen}
                    onClick={() => setThreadMenuOpen((v) => !v)}
                  >
                    <MoreVertical size={14} aria-hidden="true" />
                  </button>
                  {threadMenuOpen && (
                    <div
                      className="ag-menu-popover"
                      style={{ left: 0, top: 'calc(100% + 6px)', minWidth: 196 }}
                      role="menu"
                    >
                      {onNewConversation && (
                        <button
                          type="button"
                          className="ag-menu-item"
                          onClick={() => {
                            setThreadMenuOpen(false);
                            onNewConversation();
                          }}
                        >
                          <span>New Conversation</span>
                          <Plus size={13} />
                        </button>
                      )}
                      {onOpenReview && (
                        <button
                          type="button"
                          className="ag-menu-item"
                          onClick={() => {
                            setThreadMenuOpen(false);
                            onOpenReview();
                          }}
                        >
                          <span>Open Review &amp; Diffs</span>
                          <FileText size={13} />
                        </button>
                      )}
                      <button
                        type="button"
                        className="ag-menu-item"
                        onClick={() => {
                          setThreadMenuOpen(false);
                          onSetCenterMode('editor');
                        }}
                      >
                        <span>Open Code Editor</span>
                        <Code2 size={13} />
                      </button>
                      <button
                        type="button"
                        className="ag-menu-item"
                        onClick={() => {
                          setThreadMenuOpen(false);
                          onSetCenterMode('plugins');
                        }}
                      >
                        <span>Customizations &amp; Plugins</span>
                        <Puzzle size={13} />
                      </button>
                    </div>
                  )}
                </div>

                {onOpenReview && (
                  <button
                    type="button"
                    className="ag-icon-btn kp-topbar-btn"
                    onClick={onOpenReview}
                    aria-label="Open Review and Changes"
                    title="Review Changes & Artifacts"
                  >
                    <FileText size={14} aria-hidden="true" />
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </div>

      <div className="kp-topbar-right">
        {leftOpen && (
          <button
            type="button"
            className="kp-topbar-search"
            onClick={onOpenPalette}
            aria-label="Search commands, projects, and conversations"
            title="Search / Command Palette (Ctrl+K)"
          >
            <Search size={14} aria-hidden="true" />
            <span className="kp-topbar-label-hide-sm kp-topbar-keys" data-keys="⌘K" aria-hidden="true" />
          </button>
        )}

        <button
          type="button"
          className={`ag-icon-btn kp-topbar-btn ${centerMode === 'editor' ? 'active' : ''}`}
          onClick={() => onSetCenterMode(centerMode === 'editor' ? 'agent_thread' : 'editor')}
          aria-label="Toggle workspace code editor"
          aria-pressed={centerMode === 'editor'}
          title="Workspace Files & Code Editor"
        >
          <Code2 size={15} aria-hidden="true" />
        </button>

        {onCycleTheme && (
          <button
            type="button"
            className="ag-icon-btn kp-topbar-btn"
            onClick={onCycleTheme}
            aria-label="Switch workspace theme"
            title="Switch workspace theme"
          >
            <Palette size={15} aria-hidden="true" />
          </button>
        )}

        <button
          type="button"
          className={`ag-icon-btn kp-topbar-btn ${terminalOpen ? 'active' : ''}`}
          onClick={onToggleTerminal}
          aria-label="Toggle agent terminal"
          aria-pressed={terminalOpen}
          title={activePtyCount > 0 ? `Terminal (${activePtyCount} active) (Ctrl+J)` : 'Terminal (Ctrl+J)'}
        >
          <Terminal size={15} aria-hidden="true" />
          {activePtyCount > 0 && <span className="kp-ag-icon-dot" aria-hidden="true" />}
        </button>

        <button
          type="button"
          className={`ag-icon-btn kp-topbar-btn ${browserOpen ? 'active' : ''}`}
          onClick={onToggleBrowser}
          aria-label="Toggle preview browser"
          aria-pressed={browserOpen}
          title="Open /browser Preview"
        >
          <Globe2 size={15} aria-hidden="true" />
        </button>

        <button
          type="button"
          className={`ag-icon-btn kp-topbar-btn ${rightOpen && !browserOpen ? 'active' : ''}`}
          onClick={onToggleRight}
          aria-label={rightOpen ? 'Close side panel' : 'Open side panel'}
          aria-pressed={rightOpen && !browserOpen}
          title="Side Panel (Ctrl+.)"
        >
          {rightOpen ? <PanelRightClose size={15} aria-hidden="true" /> : <PanelRightOpen size={15} aria-hidden="true" />}
        </button>
      </div>
    </header>
  );
}
