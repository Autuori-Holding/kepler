import { previewUrl } from '../../../../shared/workspaceBrowser';
import { WorkspaceTerminal } from './WorkspaceTerminal';
import { createPortal } from 'react-dom';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, Code, File, Folder, FolderGit2, GitCommit, Play, Puzzle, RefreshCw, ShieldAlert, Terminal, Wrench } from 'lucide-react';
import { basicSetup, EditorView } from 'codemirror';
import { javascript } from '@codemirror/lang-javascript';
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { json } from '@codemirror/lang-json';
import { api } from '../apiClient';
import { ConfirmDialog, EmptyStateCard } from '../components/UiStates';
import type { InstalledPlugin } from '../../../../shared/storeCatalog';
import type { WorkspaceCommand, WorkspaceDefinition, WorkspaceEntry, WorkspaceGitState, WorkspaceJob, WorkspaceLanguageResult, WorkspaceMatch, WorkspaceText } from '../../../../shared/workspaceEditor';

function CodeSurface({ file, projectId, onEdit, jump, onDefinition }: {
  file: WorkspaceText; projectId?: string; onEdit: (text: string) => void; jump?: { path: string; line: number };
  onDefinition: (location: WorkspaceDefinition) => void;
}) {
  const languageBridge = window.kepler?.workspaceEditor;
  const [languageResult, setLanguageResult] = useState<(WorkspaceLanguageResult & { source: string; from: number; to: number })>();
  const [definitions, setDefinitions] = useState<WorkspaceDefinition[]>();
  const [webHover, setWebHover] = useState<{ symbol: string; signature: string; documentation?: string; definedIn: string; line: number } | null>(null);
  const [symbolQuery, setSymbolQuery] = useState('');
  const [languageBusy, setLanguageBusy] = useState(false);
  const [languageError, setLanguageError] = useState('');
  const parent = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView | null>(null);
  const initial = useRef(file);
  const change = useRef(onEdit);
  useEffect(() => { change.current = onEdit; }, [onEdit]);

  useEffect(() => {
    if (!parent.current) return;
    const { path, text } = initial.current;
    const ext = path.split('.').at(-1)?.toLowerCase();
    const language = ext === 'json' ? json() : ext === 'css' ? css() : ext === 'html' ? html() :
      ext && ['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs'].includes(ext)
        ? javascript({ jsx: ['tsx', 'jsx'].includes(ext), typescript: ['ts', 'tsx'].includes(ext) })
        : [];
    const crlf = text.includes('\r\n') && !text.replaceAll('\r\n', '').includes('\n');
    const view = new EditorView({
      parent: parent.current, doc: text,
      extensions: [
        basicSetup, language,
        EditorView.contentAttributes.of({ 'aria-label': `Edit ${path}` }),
        EditorView.theme({
          '&': { background: 'var(--cc-surface)', color: 'var(--cc-text)', minHeight: '25rem' },
          '.cm-gutters': { background: 'var(--cc-bg)', color: 'var(--cc-text-3)', borderColor: 'var(--cc-border)' },
          '.cm-activeLine,.cm-activeLineGutter': { background: 'var(--cc-surface-hover)' },
          '.cm-content': { caretColor: 'var(--cc-text)', fontFamily: 'var(--cc-font-mono)' },
          '.cm-scroller': { maxHeight: '65vh', overflow: 'auto' },
          '&.cm-focused': { outline: '1px solid var(--cc-accent)' },
        }),
        EditorView.updateListener.of((update) => {
          if (!update.docChanged) return;
          const value = update.state.doc.toString();
          change.current(crlf ? value.replaceAll('\n', '\r\n') : value);
        }),
      ],
    });
    editor.current = view;
    return () => { editor.current = null; view.destroy(); };
  }, []);
  useEffect(() => {
    const view = editor.current;
    if (!view || !jump || jump.path !== file.path) return;
    view.dispatch({ selection: { anchor: view.state.doc.line(Math.min(jump.line, view.state.doc.lines)).from }, scrollIntoView: true });
    view.focus();
  }, [file.path, jump]);

  async function getSuggestions() {
    const view = editor.current;
    if (!view) return;
    const source = view.state.doc.toString();
    const to = view.state.selection.main.head;
    const currentLine = view.state.doc.lineAt(to);
    const prefix = source.slice(currentLine.from, to).match(/[\w$]+$/)?.[0] ?? '';
    setLanguageBusy(true);
    setLanguageError('');
    setLanguageResult(undefined);
    setWebHover(null);
    try {
      if (languageBridge) {
        const result = await languageBridge.suggest(file.path, source, currentLine.number - 1, to - currentLine.from);
        setLanguageResult({ ...result, source, from: to - prefix.length, to });
      } else {
        const intel = await api.queryWorkspaceCodeIntel({
          filePath: file.path,
          line: currentLine.number - 1,
          column: to - currentLine.from,
          symbol: symbolQuery.trim() || undefined,
          content: source,
          projectId,
        });
        setWebHover(intel.hover);
        setLanguageResult({ suggestions: intel.suggestions, diagnostics: [], source, from: to - prefix.length, to });
      }
    } catch (error) {
      setLanguageError(error instanceof Error ? error.message : 'Code intelligence did not respond.');
    } finally {
      setLanguageBusy(false);
    }
  }

  async function findDefinition(explicitSymbol?: string) {
    const view = editor.current;
    if (!view) return;
    const cursor = view.state.selection.main.head;
    const line = view.state.doc.lineAt(cursor);
    setLanguageBusy(true);
    setLanguageError('');
    setDefinitions(undefined);
    setWebHover(null);
    try {
      if (languageBridge && !explicitSymbol) {
        const locations = await languageBridge.definition(file.path, view.state.doc.toString(), line.number - 1, cursor - line.from);
        if (locations.length === 1) onDefinition(locations[0]);
        else setDefinitions(locations);
      } else {
        const intel = await api.queryWorkspaceCodeIntel({
          filePath: file.path,
          line: line.number - 1,
          column: cursor - line.from,
          symbol: (explicitSymbol ?? symbolQuery).trim() || undefined,
          content: view.state.doc.toString(),
          projectId,
        });
        setWebHover(intel.hover);
        const mapped: WorkspaceDefinition[] = intel.definitions.map((d) => ({
          path: d.path,
          line: d.line,
          column: d.column,
        }));
        setDefinitions(mapped);
        if (intel.symbol && !symbolQuery) setSymbolQuery(intel.symbol);
      }
    } catch (error) {
      setLanguageError(error instanceof Error ? error.message : 'Code intelligence did not respond.');
    } finally { setLanguageBusy(false); }
  }

  const supportsCodeIntel = /\.(?:[cm]?[jt]sx?|py|rs|go)$/i.test(file.path);

  return (
    <div
      onKeyDown={(event) => {
        if (event.key === 'F12' && supportsCodeIntel) {
          event.preventDefault();
          void findDefinition();
        }
      }}
    >
      <div className="vdo-code-surface" ref={parent} />
      {supportsCodeIntel && (
        <div className="vdo-code-suggestions">
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
            <button type="button" className="cc-btn cc-btn-sm" title="Request symbol hover & suggestions at the cursor"
              disabled={languageBusy} onClick={() => void getSuggestions()}>
              {languageBusy ? 'Analyzing…' : languageBridge ? 'Code suggestions' : 'Symbol Hover'}
            </button>
            <button type="button" className="cc-btn cc-btn-sm" title="Go to definition (F12)"
              disabled={languageBusy} onClick={() => void findDefinition()}>
              Go to Definition (F12)
            </button>
            {!languageBridge && (
              <form
                style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
                onSubmit={(e) => {
                  e.preventDefault();
                  void findDefinition(symbolQuery);
                }}
              >
                <input
                  aria-label="Lookup workspace symbol"
                  className="cc-input cc-mono"
                  style={{ fontSize: 11.5, width: 170 }}
                  placeholder="Lookup symbol…"
                  value={symbolQuery}
                  onChange={(e) => setSymbolQuery(e.target.value)}
                />
                <button type="submit" className="cc-btn cc-btn-sm" disabled={languageBusy || !symbolQuery.trim()}>
                  Find Symbol
                </button>
              </form>
            )}
          </div>

          {webHover && (
            <div
              aria-label="Symbol hover details"
              style={{
                marginTop: 6,
                padding: '6px 9px',
                borderRadius: 6,
                border: '1px solid var(--cc-border)',
                background: 'var(--cc-bg)',
                fontSize: 11.5,
              }}
            >
              <div className="cc-mono" style={{ color: 'var(--cc-accent)', fontWeight: 600 }}>
                {webHover.signature}
              </div>
              {webHover.documentation && (
                <div style={{ color: 'var(--cc-text-2)', marginTop: 3 }}>{webHover.documentation}</div>
              )}
              <div className="cc-mono" style={{ color: 'var(--cc-text-3)', fontSize: 10.5, marginTop: 3 }}>
                Defined in {webHover.definedIn}:{webHover.line}
              </div>
            </div>
          )}

          {definitions && (definitions.length ? <ul style={{ marginTop: 6 }}>
            {definitions.map((location) => <li key={JSON.stringify(location)}>
              <button type="button" className="cc-btn cc-btn-sm cc-mono" onClick={() => onDefinition(location)}>
                {location.path}:{location.line}
              </button>
            </li>)}
          </ul> : <p>No definition found in this project.</p>)}
          {languageError && <p role="status">{languageError}</p>}
          {languageResult && <>
            {languageResult.suggestions.length > 0 ? <div className="vdo-workspace-actions" aria-label="Code suggestions">
              {languageResult.suggestions.slice(0, 24).map((suggestion) => <button key={suggestion} type="button" className="cc-btn cc-btn-sm"
                onClick={() => {
                  const view = editor.current;
                  if (!view) return;
                  if (view.state.doc.toString() !== languageResult.source) {
                    setLanguageError('The file changed. Request suggestions again.');
                    setLanguageResult(undefined);
                    return;
                  }
                  view.dispatch({ changes: { from: languageResult.from, to: languageResult.to, insert: suggestion },
                    selection: { anchor: languageResult.from + suggestion.length } });
                  view.focus();
                  setLanguageResult(undefined);
                }}>{suggestion}</button>)}
            </div> : null}
            {languageResult.diagnostics.length > 0 && <ul aria-label="Language server diagnostics">
              {languageResult.diagnostics.map(({ line, message }, index) => <li key={index}>Line {line} · {message}</li>)}
            </ul>}
          </>}
        </div>
      )}
    </div>
  );
}

type Draft = WorkspaceText & { edited: string };

interface WorkspaceEditorProps {
  projectId?: string;
  plugins?: InstalledPlugin[];
  onWorkspaceAttached?: () => Promise<void>;
  onDirty?: (dirty: boolean) => void;
  directoryHint?: string;
  openFileHint?: { path: string; line?: number; rev: number };
  explorerHost?: HTMLElement | null;
  taskHost?: HTMLElement | null;
  tasksOpen?: boolean;
  folderRequest?: number;
  onAskAboutFolder?: (root: string) => Promise<void>;
  onToggleTasks?: () => void;
  onOpenPreview?: (url: string, root: string) => void;
  active?: boolean;
}

function buildDirectoryEntries(allPaths: string[], currentDir: string): WorkspaceEntry[] {
  const prefix = currentDir ? `${currentDir}/` : '';
  const folderSet = new Set<string>();
  const fileEntries: WorkspaceEntry[] = [];
  for (const rel of allPaths) {
    if (prefix && !rel.startsWith(prefix)) continue;
    const rest = prefix ? rel.slice(prefix.length) : rel;
    if (!rest) continue;
    const slashIdx = rest.indexOf('/');
    if (slashIdx !== -1) {
      folderSet.add(rest.slice(0, slashIdx));
    } else {
      fileEntries.push({ path: rel, name: rest, directory: false });
    }
  }
  const folders: WorkspaceEntry[] = Array.from(folderSet)
    .sort((a, b) => a.localeCompare(b))
    .map((name) => ({ path: prefix ? `${prefix}${name}` : name, name, directory: true }));
  fileEntries.sort((a, b) => a.name.localeCompare(b.name));
  return [...folders, ...fileEntries];
}

export function WorkspaceEditorView({
  projectId,
  plugins = [],
  onWorkspaceAttached,
  onDirty,
  directoryHint,
  openFileHint,
  explorerHost,
  taskHost,
  tasksOpen,
  onToggleTasks,
  folderRequest = 0,
  onAskAboutFolder,
  onOpenPreview,
  active: isViewActive = true,
}: WorkspaceEditorProps) {
  const bridge = window.kepler?.workspaceEditor;
  const [root, setRoot] = useState('');
  const [directory, setDirectory] = useState('');
  const [entries, setEntries] = useState<WorkspaceEntry[]>([]);
  const [webAllPaths, setWebAllPaths] = useState<string[]>([]);
  const [webAttached, setWebAttached] = useState<boolean>(true);
  const [webShellOut, setWebShellOut] = useState<{ command: string; ok: boolean; stdout: string; stderr: string; durationMs: number } | null>(null);
  const [pluginResult, setPluginResult] = useState<{
    ok: boolean;
    action: string;
    pluginName: string;
    filePath?: string;
    findings: Array<{ line: number; severity: 'high' | 'medium' | 'info'; rule: string; message: string }>;
    output: string;
    durationMs: number;
  } | null>(null);
  const [filter, setFilter] = useState('');
  const [newName, setNewName] = useState('');
  const [query, setQuery] = useState('');
  const [shellOpen, setShellOpen] = useState(false);
  const [matches, setMatches] = useState<WorkspaceMatch[]>();
  const [jump, setJump] = useState<{ path: string; line: number }>();
  const [cloneSlug, setCloneSlug] = useState('');
  const [showClone, setShowClone] = useState(false);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [active, setActive] = useState('');
  const [generation, setGeneration] = useState(0);
  const [diff, setDiff] = useState<WorkspaceGitState>();
  const [prTitle, setPrTitle] = useState('');
  const [prBody, setPrBody] = useState('');
  const [commitMessage, setCommitMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [pendingConfirm, setPendingConfirm] = useState<{
    title: string;
    description: string;
    confirmLabel: string;
    tone?: 'default' | 'danger';
    action: () => void | Promise<void>;
  } | null>(null);
  const [jobs, setJobs] = useState<WorkspaceJob[]>([]);
  const [selectedJob, setSelectedJob] = useState('');
  const currentJob = jobs.find((job) => job.id === selectedJob) ?? jobs.at(-1);
  const previewLinks = [...new Set(
    (currentJob?.status === 'running' ? currentJob.output.match(/https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d{1,5}(?:\/[^\s<>"'\x1b]*)?/g) ?? [] : [])
      .map((url) => previewUrl(url)?.href).filter((url): url is string => !!url),
  )].slice(0, 4);
  const draft = drafts.find((file) => file.path === active);
  const dirty = drafts.some((file) => file.text !== file.edited);

  const visibleEntries = useMemo(() => {
    const source = bridge ? entries : buildDirectoryEntries(webAllPaths, directory);
    return source.filter((entry) => entry.name.toLowerCase().includes(filter.toLowerCase()));
  }, [bridge, entries, webAllPaths, directory, filter]);

  useEffect(() => {
    onDirty?.(dirty);
    return () => onDirty?.(false);
  }, [dirty, onDirty]);

  useEffect(() => {
    if (!dirty) return;
    const confirmExit = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', confirmExit);
    return () => window.removeEventListener('beforeunload', confirmExit);
  }, [dirty]);

  const loadWebWorkspace = useCallback(async (overrideProjectId?: string) => {
    if (bridge) return;
    try {
      const res = await api.getWorkspaceFiles(overrideProjectId ?? projectId);
      setWebAttached(res.attached);
      if (res.attached) {
        const paths = res.files.map((f) => f.path);
        setWebAllPaths(paths);
        setRoot(res.repoFullName || 'local/workspace');
      } else {
        setWebAllPaths([]);
        setRoot('');
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    }
  }, [bridge, projectId]);

  useEffect(() => {
    if (!bridge) {
      void loadWebWorkspace();
      return;
    }
    let mounted = true;
    void bridge.currentFolder().then(async (path) => {
      if (!path) return;
      const files = await bridge.list('');
      if (!mounted) return;
      setRoot(path);
      setEntries(files);
    }).catch((error: unknown) => { if (mounted) setMessage(String(error)); });
    return () => { mounted = false; };
  }, [bridge, loadWebWorkspace]);

  useEffect(() => {
    if (!bridge || !root) return;
    let mounted = true;
    const poll = () => {
      void bridge.jobs().then((items) => { if (mounted) setJobs(items); }).catch(() => undefined);
    };
    poll();
    const timer = window.setInterval(poll, 1200);
    return () => { mounted = false; clearInterval(timer); };
  }, [bridge, root]);

  async function startCommand(command: WorkspaceCommand) {
    if (!bridge) return;
    await bridge.run(command);
    setJobs(await bridge.jobs());
    setSelectedJob('');
  }

  async function runWebCommand(command: string) {
    const res = await api.execWebShell(command, projectId);
    setWebShellOut(res);
  }

  const enabledPlugins = useMemo(() => plugins.filter((p) => p.enabled), [plugins]);
  const hasPlugin = useCallback(
    (slug: string, cat: InstalledPlugin['category']) =>
      enabledPlugins.some((p) => p.slug === slug || p.category === cat),
    [enabledPlugins],
  );

  async function runPluginAction(
    action: 'typecheck_workspace' | 'run_file_tests' | 'lint_file' | 'git_blame_file' | 'security_scan_file',
  ) {
    const res = await api.runWorkspacePluginAction({
      action,
      filePath: draft?.path,
      projectId,
    });
    setPluginResult(res);
  }

  async function run(task: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setMessage('');
    try {
      await task();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  async function showFolder(path: string) {
    if (!bridge) {
      setDirectory(path);
      setFilter('');
      return;
    }
    setEntries(await bridge.list(path));
    setDirectory(path);
    setFilter('');
  }

  async function switchFolder(open: () => Promise<string | null>) {
    const performSwitch = async () => {
      const path = await open();
      if (!path) return;
      setRoot(path);
      setDrafts([]);
      setActive('');
      setMatches(undefined);
      setQuery('');
      setNewName('');
      setShellOpen(false);
      setJump(undefined);
      setDiff(undefined);
      setJobs([]);
      setSelectedJob('');
      setShowClone(false);
      await showFolder('');
    };
    if (dirty) {
      setPendingConfirm({
        title: 'Discard Unsaved Editor Changes?',
        description: 'Switching workspace folders will discard unsaved edits in the currently open files.',
        confirmLabel: 'Discard & Switch',
        tone: 'danger',
        action: () => run(performSwitch),
      });
      return;
    }
    await performSwitch();
  }

  async function openFolder() {
    if (bridge) {
      await switchFolder(() => bridge.openFolder(directoryHint));
      return;
    }
    let targetProjectId = projectId;
    if (!targetProjectId) {
      const created = await api.createProject({
        name: 'Kepler Workspace',
        description: 'Local workspace checkout',
      });
      targetProjectId = created.project.id;
    }
    const res = await api.attachCurrentWorkspace(targetProjectId);
    setMessage(`Attached ${res.repository.fullName} (${res.repository.defaultBranch})`);
    await onWorkspaceAttached?.();
    await loadWebWorkspace(targetProjectId);
  }

  const lastFolderRequest = useRef(0);
  useEffect(() => {
    if (folderRequest <= lastFolderRequest.current) return;
    lastFolderRequest.current = folderRequest;
    void run(openFolder);
  });

  const lastOpenFileRev = useRef(0);
  useEffect(() => {
    if (!openFileHint || openFileHint.rev <= lastOpenFileRev.current) return;
    lastOpenFileRev.current = openFileHint.rev;
    const targetPath = openFileHint.path.replace(/^\/+/, '');
    const lineNum = openFileHint.line;
    void (async () => {
      try {
        if (!drafts.some((file) => file.path === targetPath)) {
          if (bridge) {
            const file = await bridge.read(targetPath);
            setDrafts((existing) => [...existing, { ...file, edited: file.text }]);
          } else {
            const file = await api.getWorkspaceFile(targetPath, projectId);
            setDrafts((existing) => [
              ...existing,
              { path: file.path, text: file.content, revision: String(Date.now()), edited: file.content },
            ]);
          }
        }
        setActive(targetPath);
        if (lineNum && lineNum > 0) {
          setJump({ path: targetPath, line: lineNum });
        }
      } catch (err) {
        setMessage(err instanceof Error ? err.message : `Could not open ${targetPath}`);
      }
    })();
  }, [openFileHint, bridge, drafts, projectId]);

  async function openEntry(entry: WorkspaceEntry) {
    if (entry.directory) {
      await showFolder(entry.path);
      return;
    }
    if (!drafts.some((file) => file.path === entry.path)) {
      if (bridge) {
        const file = await bridge.read(entry.path);
        setDrafts((existing) => [...existing, { ...file, edited: file.text }]);
      } else {
        const file = await api.getWorkspaceFile(entry.path, projectId);
        setDrafts((existing) => [
          ...existing,
          { path: file.path, text: file.content, revision: String(Date.now()), edited: file.content },
        ]);
      }
    }
    setActive(entry.path);
  }

  async function createFile() {
    if (!newName.trim()) return;
    const targetPath = directory ? `${directory}/${newName.trim()}` : newName.trim();
    if (bridge) {
      const file = await bridge.create(targetPath);
      setDrafts((existing) => [...existing, { ...file, edited: file.text }]);
      setActive(file.path);
      setNewName('');
      await showFolder(directory);
      return;
    }
    await api.saveWorkspaceFile({ path: targetPath, content: '', projectId });
    setDrafts((existing) => [
      ...existing,
      { path: targetPath, text: '', revision: String(Date.now()), edited: '' },
    ]);
    setActive(targetPath);
    setNewName('');
    await loadWebWorkspace();
    setMessage(`Created ${targetPath}`);
  }

  async function save() {
    if (!draft || draft.text === draft.edited) return;
    if (bridge) {
      const saved = await bridge.save({ path: draft.path, revision: draft.revision, text: draft.edited });
      setDrafts((existing) => existing.map((file) => file.path === saved.path ? { ...file, ...saved } : file));
      setDiff(undefined);
      setMessage(`Saved ${saved.path}`);
      return;
    }
    await api.saveWorkspaceFile({ path: draft.path, content: draft.edited, projectId });
    setDrafts((existing) =>
      existing.map((file) =>
        file.path === draft.path ? { ...file, text: draft.edited, revision: String(Date.now()) } : file,
      ),
    );
    setDiff(undefined);
    setMessage(`Saved ${draft.path}`);
  }

  async function reload() {
    if (!draft) return;
    const performReload = async () => {
      if (bridge) {
        const file = await bridge.read(draft.path);
        setDrafts((existing) => existing.map((item) => item.path === file.path ? { ...file, edited: file.text } : item));
      } else {
        const file = await api.getWorkspaceFile(draft.path, projectId);
        setDrafts((existing) =>
          existing.map((item) =>
            item.path === file.path ? { ...item, text: file.content, edited: file.content } : item,
          ),
        );
      }
      setGeneration((value) => value + 1);
    };
    if (draft.text !== draft.edited) {
      setPendingConfirm({
        title: 'Discard Unsaved File Changes?',
        description: `Reload ${draft.path} from disk and discard your unsaved edits?`,
        confirmLabel: 'Discard & Reload',
        tone: 'danger',
        action: () => run(performReload),
      });
      return;
    }
    await performReload();
  }

  const explorer = (
        <aside className="vdo-file-explorer" aria-label="File explorer">
          <strong title={root}>{root.split('/').at(-1) || root}</strong>
          <details>
            <summary>Search project</summary>
            <form onSubmit={(event) => {
              event.preventDefault();
              void run(async () => {
                if (bridge) {
                  setMatches(await bridge.search(query));
                } else {
                  const res = await api.searchWorkspaceFiles(query, projectId);
                  setMatches(res.matches);
                }
              });
            }}>
              <input aria-label="Search project text" className="cc-input" value={query} required maxLength={240}
                onChange={(event) => setQuery(event.target.value)} />
              <button type="submit" className="cc-btn" disabled={busy}>Search</button>
            </form>
            {matches && (matches.length ? <ul>
              {matches.map((hit) => <li key={JSON.stringify([hit.path, hit.line])}>
                <button type="button" className="ag-ghost-btn" disabled={busy} title={hit.text} onClick={() => void run(async () => {
                  await openEntry({ path: hit.path, name: hit.path, directory: false });
                  setJump(hit);
                })}><span>{hit.path}:{hit.line}</span></button>
              </li>)}
            </ul> : <p>No matches</p>)}
          </details>
          <details>
            <summary>New file</summary>
            <form onSubmit={(event) => { event.preventDefault(); void run(createFile); }}>
              <input aria-label="New filename" className="cc-input" value={newName} required
                onChange={(event) => setNewName(event.target.value)} />
              <button type="submit" className="cc-btn" disabled={busy}>Create file</button>
            </form>
          </details>
          {directory && <button type="button" className="cc-btn" disabled={busy}
            onClick={() => void run(() => showFolder(directory.split('/').slice(0, -1).join('/')))}>Parent folder</button>}
          <label>
            Filter this folder
            <input className="cc-input" value={filter} onChange={(event) => setFilter(event.target.value)} />
          </label>
          <ul>
            {visibleEntries.map((entry) => (
              <li key={entry.path}>
                <button type="button" className="ag-ghost-btn" disabled={busy} title={entry.path}
                  onClick={() => void run(() => openEntry(entry))}>
                  {entry.directory ? <Folder size={14} /> : <File size={14} />}
                  <span>{entry.name}</span>
                </button>
              </li>
            ))}
          </ul>
        </aside>
  );

  const projectTasks = bridge ? (
          <details className="vdo-editor-diff" open={taskHost ? true : undefined}>
            <summary>Project tasks and Docker Compose</summary>
            <button type="button" className="cc-btn" aria-pressed={shellOpen}
              onClick={() => setShellOpen((open) => !open)}>{shellOpen ? 'Close local shell' : 'Open local shell'}</button>
            {shellOpen && <WorkspaceTerminal bridge={bridge} />}
            <div className="vdo-workspace-actions" role="group" aria-label="Project commands">
              {([
                ['dev', 'Run dev'], ['test', 'Run tests'], ['build', 'Build'],
                ['compose-up', 'Compose up'], ['compose-stop', 'Compose stop'],
                ['compose-status', 'Compose status'], ['compose-logs', 'Compose logs'],
              ] as const).map(([command, label]) => (
                <button key={command} type="button" className="cc-btn" disabled={busy}
                  onClick={() => void run(() => startCommand(command))}>{label}</button>
              ))}
            </div>
            {jobs.length > 0 && <>
              <div className="vdo-workspace-actions" role="group" aria-label="Task output">
                {jobs.map((job) => <button key={job.id} type="button" className="cc-btn"
                  aria-pressed={currentJob?.id === job.id} onClick={() => setSelectedJob(job.id)}>
                  {job.command} · {job.status}
                </button>)}
              </div>
              {currentJob && <>
                <p>{currentJob.status}{currentJob.exitCode != null ? ` · exit ${currentJob.exitCode}` : ''}</p>
                {currentJob.status === 'running' && <button type="button" className="cc-btn" onClick={() => void run(async () => {
                  await bridge.stop(currentJob.id);
                  setJobs(await bridge.jobs());
                })}>Stop task</button>}
                {onOpenPreview && previewLinks.map((url) => <button key={url} type="button" className="cc-btn"
                  onClick={() => onOpenPreview(url, root)}>Preview {url}</button>)}
                <pre aria-label="Task output">{currentJob.output || 'No output yet.'}</pre>
              </>}
            </>}
          </details>
  ) : (
          <details className="vdo-editor-diff" open={taskHost ? true : undefined}>
            <summary><Terminal size={13} style={{ verticalAlign: 'middle', marginRight: 6 }} />Workspace Checks &amp; Shell</summary>
            <div className="vdo-workspace-actions" role="group" aria-label="Safe workspace commands">
              {(['git status', 'git log', 'git diff --stat', 'npm run lint', 'npm run build'] as const).map((cmd) => (
                <button key={cmd} type="button" className="cc-btn cc-btn-sm" disabled={busy}
                  onClick={() => void run(() => runWebCommand(cmd))}>{cmd}</button>
              ))}
            </div>
            {webShellOut && (
              <pre aria-label="Command output" style={{ marginTop: 8 }}>
                {`$ ${webShellOut.command} (${webShellOut.ok ? 'ok' : 'failed'} · ${webShellOut.durationMs}ms)\n${webShellOut.stdout || ''}${webShellOut.stderr ? `\n${webShellOut.stderr}` : ''}`}
              </pre>
            )}
          </details>
  );

  return (
    <div className="vdo-editor-workspace" onKeyDown={(event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        void run(save);
      }
    }}>
      <header className="vdo-workspace-actions">
        {isViewActive ? (
          <h1 className="kp-editor-heading">Editor</h1>
        ) : (
          <span className="kp-editor-heading" aria-hidden="true">Editor</span>
        )}
        {bridge ? (
          <button type="button" className="cc-btn cc-btn-primary kp-touch-btn" disabled={busy} onClick={() => void run(openFolder)}>
            {directoryHint && root !== directoryHint ? 'Open mission folder' : 'Open folder'}
          </button>
        ) : root ? (
          <button type="button" className="cc-btn cc-btn-primary kp-touch-btn" disabled={busy} onClick={() => void run(openFolder)}>
            <RefreshCw size={13} aria-hidden="true" /> Refresh files
          </button>
        ) : null}
        {bridge && <button type="button" className="cc-btn" aria-expanded={showClone} disabled={busy}
          onClick={() => setShowClone((value) => !value)}>Clone GitHub repo</button>}
        {root && onAskAboutFolder && <button type="button" className="cc-btn" disabled={busy}
          onClick={() => void run(() => onAskAboutFolder(root))}>Ask an agent</button>}
        {root && onToggleTasks && <button type="button" className="cc-btn" aria-pressed={tasksOpen}
          onClick={onToggleTasks}>Tasks</button>}
        {root && <button type="button" className="cc-btn" disabled={busy} onClick={() => void run(async () => {
          if (bridge) {
            setDiff(await bridge.diff());
          } else {
            const res = await api.getWorkspaceGitDiff(projectId);
            setDiff({
              branch: res.branch,
              status: res.status,
              patch: res.diff,
              stagedPatch: '',
              stagedTree: null,
            });
          }
        })}>Git diff</button>}
      </header>
      {showClone && bridge && <form className="vdo-workspace-actions" onSubmit={(event) => {
        event.preventDefault();
        void run(() => switchFolder(() => bridge.cloneGitHub(cloneSlug.trim())));
      }}>
        <label>Repository<input className="cc-input" value={cloneSlug} placeholder="owner/repository" required
          onChange={(event) => setCloneSlug(event.target.value)} /></label>
        <button type="submit" className="cc-btn" disabled={busy}>Choose destination and clone</button>
      </form>}
      {!bridge && !webAttached && (
        <EmptyStateCard
          icon={<FolderGit2 size={20} />}
          title="No local repository checkout attached yet"
          description="Attach the local workspace directory to browse, edit, search, and diff files directly in Kepler."
          actionLabel="Attach Local Workspace"
          onAction={() => void run(openFolder)}
        />
      )}
      {message && <p role="status">{message}</p>}
      {root && <div className={explorerHost ? "vdo-editor-layout vdo-editor-layout-docked" : "vdo-editor-layout"}>
        {explorerHost ? createPortal(explorer, explorerHost) : explorer}
        <section aria-label="Open files">
          {drafts.length > 0 && <div className="vdo-workspace-actions" role="group" aria-label="Open files">
            {drafts.map((file) => <button key={file.path} type="button" className="cc-btn" title={file.path}
              aria-pressed={file.path === active} disabled={busy} onClick={() => setActive(file.path)}>
              {file.path.split('/').at(-1)}{file.edited !== file.text ? ' *' : ''}
            </button>)}
          </div>}
          {draft && <>
            <div className="vdo-workspace-actions vdo-editor-file-toolbar">
              <code>{draft.path}</code>
              <button type="button" className="cc-btn" disabled={busy} onClick={() => void run(reload)}>Reload</button>
              <button type="button" className="cc-btn cc-btn-primary" disabled={busy || draft.text === draft.edited}
                onClick={() => void run(save)}>Save</button>
              {!bridge && enabledPlugins.length > 0 && (
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 5, marginLeft: 'auto', flexWrap: 'wrap' }} role="group" aria-label="Active IDE plugin actions">
                  <span className="cc-row-meta" style={{ margin: 0, display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                    <Puzzle size={11} style={{ color: 'var(--cc-accent)' }} />
                    Plugins:
                  </span>
                  {hasPlugin('security-sast-scanner', 'security') && (
                    <button type="button" className="cc-btn cc-btn-sm" disabled={busy} onClick={() => void run(() => runPluginAction('security_scan_file'))}>
                      <ShieldAlert size={11} /> Security Guard
                    </button>
                  )}
                  {hasPlugin('eslint-autofix-guard', 'lint') && (
                    <button type="button" className="cc-btn cc-btn-sm" disabled={busy} onClick={() => void run(() => runPluginAction('lint_file'))}>
                      <Wrench size={11} /> Lint File
                    </button>
                  )}
                  {hasPlugin('gitlens-diff-inspector', 'git') && (
                    <button type="button" className="cc-btn cc-btn-sm" disabled={busy} onClick={() => void run(() => runPluginAction('git_blame_file'))}>
                      <GitCommit size={11} /> Git History
                    </button>
                  )}
                  {hasPlugin('typescript-strict-lsp', 'language') && (
                    <button type="button" className="cc-btn cc-btn-sm" disabled={busy} onClick={() => void run(() => runPluginAction('typecheck_workspace'))}>
                      <CheckCircle2 size={11} /> Typecheck
                    </button>
                  )}
                  {hasPlugin('vitest-runner-bridge', 'testing') && /\.(test|spec)\.(ts|tsx|js|mjs)$/i.test(draft.path) && (
                    <button type="button" className="cc-btn cc-btn-sm" disabled={busy} onClick={() => void run(() => runPluginAction('run_file_tests'))}>
                      <Play size={11} /> Run Tests
                    </button>
                  )}
                </div>
              )}
            </div>
            <CodeSurface projectId={projectId} onDefinition={(location) => void run(async () => {
              await openEntry({ path: location.path, name: location.path, directory: false });
              setJump(location);
            })} jump={jump} key={`${draft.path}:${generation}`} file={{ ...draft, text: draft.edited }} onEdit={(edited) =>
              setDrafts((existing) => existing.map((file) => file.path === draft.path ? { ...file, edited } : file))} />
            {pluginResult && (
              <details open className="vdo-editor-diff" aria-label="IDE plugin diagnostics">
                <summary>
                  <Puzzle size={12} style={{ verticalAlign: 'middle', marginRight: 5, color: pluginResult.ok ? 'var(--cc-ok)' : 'var(--cc-danger)' }} />
                  {pluginResult.pluginName} · {pluginResult.ok ? 'PASSED' : 'ISSUES FOUND'} · {pluginResult.findings.length} findings · {pluginResult.durationMs}ms
                </summary>
                <pre style={{ marginTop: 6 }}>{pluginResult.output}</pre>
              </details>
            )}
          </>}
          {!draft && <p><Code size={16} /> Select a file from the explorer to edit.</p>}
          {taskHost ? createPortal(projectTasks, taskHost) : projectTasks}
          {diff && <details open className="vdo-editor-diff">
            <summary>Source control · {diff.branch}</summary>
            {onOpenPreview && previewLinks.map((url) => <button key={url} type="button" className="cc-btn"
              onClick={() => onOpenPreview(url, root)}>Preview {url}</button>)}
            {bridge && (
              <>
                <div className="vdo-workspace-actions">
                  {draft && <button type="button" className="cc-btn" disabled={busy || draft.text !== draft.edited}
                    onClick={() => void run(async () => {
                      setMessage(await bridge.git({ action: 'stage', path: draft.path }));
                      setDiff(await bridge.diff());
                    })}>Stage current file</button>}
                  <button type="button" className="cc-btn" disabled={busy || diff.branch === 'HEAD'}
                    onClick={() => {
                      const branch = diff.branch;
                      setPendingConfirm({
                        title: 'Push Branch to Origin',
                        description: `Push committed changes on branch ${branch} to origin?`,
                        confirmLabel: 'Push Branch',
                        action: () => run(async () => setMessage(await bridge.git({ action: 'push', branch }))),
                      });
                    }}>Push branch</button>
                </div>
                {diff.stagedTree && <form className="vdo-workspace-actions" onSubmit={(event) => {
                  event.preventDefault();
                  const stagedTree = diff.stagedTree;
                  if (!stagedTree) return;
                  void run(async () => {
                    setMessage(await bridge.git({ action: 'commit', message: commitMessage, stagedTree }));
                    setCommitMessage('');
                    setDiff(await bridge.diff());
                  });
                }}>
                  <label>Commit staged changes<input className="cc-input" value={commitMessage} required maxLength={2000}
                    onChange={(event) => setCommitMessage(event.target.value)} /></label>
                  <button className="cc-btn cc-btn-primary" disabled={busy || !commitMessage.trim()}>Commit</button>
                </form>}
                {diff.branch !== 'HEAD' && <details>
                  <summary>Open GitHub pull request</summary>
                  <form className="vdo-workspace-actions" onSubmit={(event) => {
                    event.preventDefault();
                    const branch = diff.branch;
                    const title = prTitle;
                    const body = prBody;
                    setPendingConfirm({
                      title: 'Create GitHub Pull Request',
                      description: `Open a pull request from ${branch} titled "${title}"?`,
                      confirmLabel: 'Create Pull Request',
                      action: () =>
                        run(async () => {
                          setMessage(await bridge.git({ action: 'pull-request', branch, title, body }));
                          setPrTitle('');
                          setPrBody('');
                        }),
                    });
                  }}>
                    <label>Title<input className="cc-input" required maxLength={200} value={prTitle}
                      onChange={(event) => setPrTitle(event.target.value)} /></label>
                    <label>Description<textarea className="cc-input" maxLength={20000} value={prBody}
                      onChange={(event) => setPrBody(event.target.value)} /></label>
                    <button className="cc-btn cc-btn-primary" disabled={busy || !prTitle.trim()}>Create pull request</button>
                  </form>
                </details>}
              </>
            )}
            {diff.stagedPatch && <pre aria-label="Staged diff">{diff.stagedPatch}</pre>}
            <pre aria-label="Working tree diff">{[diff.status, diff.patch].filter(Boolean).join('\n') || 'Clean working tree. No local modifications.'}</pre>
          </details>}
        </section>
      </div>}

      <ConfirmDialog
        open={Boolean(pendingConfirm)}
        title={pendingConfirm?.title ?? ''}
        description={pendingConfirm?.description ?? ''}
        confirmLabel={pendingConfirm?.confirmLabel ?? 'Confirm'}
        tone={pendingConfirm?.tone ?? 'primary'}
        busy={busy}
        onCancel={() => setPendingConfirm(null)}
        onConfirm={async () => {
          const target = pendingConfirm;
          setPendingConfirm(null);
          if (target) await target.action();
        }}
      />
    </div>
  );
}
