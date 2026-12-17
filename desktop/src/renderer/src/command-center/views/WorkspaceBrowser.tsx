import { useEffect, useId, useRef, useState, type FormEvent, type ReactElement } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  ChevronLeft,
  Crosshair,
  ExternalLink,
  FileSearch,
  Globe2,
  Lock,
  Maximize2,
  Minimize2,
  Monitor,
  PanelRightClose,
  Plug,
  RotateCw,
  ScanSearch,
  Send,
  ShieldCheck,
  Smartphone,
  Square,
  Tablet,
  X,
} from 'lucide-react';
import type {
  ChromeDevToolsMcpStatus,
  LiveBrowserInspectResult,
} from '../../../../shared/storeCatalog';
import type {
  BrowserReviewEvidence,
  WorkspaceBrowserBridge,
  WorkspaceBrowserState,
} from '../../../../shared/workspaceBrowser';
import { api } from '../apiClient';

interface Props {
  width: number;
  obscured: boolean;
  sessionLabel?: string;
  sessionId?: string;
  baseCommitSha?: string;
  initialUrl?: string;
  initialUrlSeq?: number;
  isFullscreen?: boolean;
  onToggleFullscreen?: () => void;
  onBackToLauncher?: () => void;
  onEvidenceSaved: () => void;
  onClose: () => void;
  onUseAgent: (configPath: string) => void;
  onUseSelection: (context: { url: string; text: string }) => void;
}

type ViewportPreset = 'desktop' | 'tablet' | 'mobile';
type WebRenderMode = 'iframe' | 'snapshot';

const initialState: WorkspaceBrowserState = {
  url: '',
  loading: false,
  canGoBack: false,
  canGoForward: false,
  error: null,
};

function sanitizePreviewUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const candidate = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : /^(localhost|127\.0\.0\.1)(:\d+)?(\/.*)?$/i.test(trimmed)
      ? `http://${trimmed}`
      : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function isLocalhostUrl(raw: string): boolean {
  if (!raw) return false;
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(raw).hostname);
  } catch {
    return false;
  }
}

function isHttpsUrl(raw: string): boolean {
  if (!raw) return false;
  try {
    return new URL(raw).protocol === 'https:';
  } catch {
    return false;
  }
}

export function WorkspaceBrowser({
  width: _width,
  obscured,
  sessionLabel,
  sessionId,
  baseCommitSha,
  initialUrl,
  initialUrlSeq,
  isFullscreen = false,
  onToggleFullscreen,
  onBackToLauncher,
  onEvidenceSaved,
  onClose,
  onUseAgent,
  onUseSelection,
}: Props): ReactElement {
  const browser = window.kepler?.workspaceBrowser;
  const viewport = useRef<HTMLDivElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const inputId = useId();

  const [address, setAddress] = useState(initialUrl ?? '');
  const [webHistory, setWebHistory] = useState<string[]>(() => {
    const safe = initialUrl ? sanitizePreviewUrl(initialUrl) : null;
    return safe ? [safe] : [];
  });
  const [webHistoryIdx, setWebHistoryIdx] = useState<number>(() =>
    initialUrl && sanitizePreviewUrl(initialUrl) ? 0 : -1,
  );
  const webUrl = webHistoryIdx >= 0 ? webHistory[webHistoryIdx] ?? '' : '';

  const [webFrameKey, setWebFrameKey] = useState(0);
  const [webLoading, setWebLoading] = useState(false);
  const [renderMode, setRenderMode] = useState<WebRenderMode>('iframe');
  const [viewportPreset, setViewportPreset] = useState<ViewportPreset>('desktop');
  const [state, setState] = useState(initialState);
  const [statusNote, setStatusNote] = useState('');
  const [outcome, setOutcome] = useState<BrowserReviewEvidence['outcome']>();
  const [savingEvidence, setSavingEvidence] = useState(false);
  const [opening, setOpening] = useState(false);
  const [access, setAccess] = useState<Awaited<ReturnType<WorkspaceBrowserBridge['enableAgent']>>>();
  const [changingAccess, setChangingAccess] = useState(false);
  const [clickToFixOpen, setClickToFixOpen] = useState(false);
  const [fixTargetHint, setFixTargetHint] = useState('');
  const [fixNote, setFixNote] = useState('');

  // Live Browser Production Verifier + Chrome DevTools MCP bridge
  const [inspecting, setInspecting] = useState(false);
  const [auditOpen, setAuditOpen] = useState(false);
  const [audit, setAudit] = useState<LiveBrowserInspectResult | null>(null);
  const [chromeMcp, setChromeMcp] = useState<ChromeDevToolsMcpStatus | null>(null);

  const canEnableAgent = isLocalhostUrl(state.url);
  const activeUrl = browser ? state.url : webUrl;
  const isBusyLoading = browser ? opening || state.loading : webLoading || inspecting;

  function report(reason: unknown) {
    setStatusNote(reason instanceof Error ? reason.message : String(reason));
  }

  useEffect(() => {
    void api
      .getChromeMcpStatus()
      .then((res) => setChromeMcp(res.chromeMcp))
      .catch(() => undefined);
  }, []);

  async function runLiveVerify(targetUrl: string, recordSubagent = true): Promise<void> {
    const safe = sanitizePreviewUrl(targetUrl);
    if (!safe) {
      setStatusNote('Enter a valid http:// or https:// URL.');
      return;
    }
    setInspecting(true);
    setStatusNote(`Running Live Browser Production Verifier on ${safe}…`);
    try {
      const res = await api.inspectBrowserUrl(safe, { recordSubagent });
      setAudit(res.inspection);
      setChromeMcp(res.chromeMcp);
      setAuditOpen(true);
      if (!browser && res.inspection.iframeBlocked) {
        setRenderMode('snapshot');
      }
      setStatusNote(
        `Verified HTTP ${res.inspection.statusCode} (${res.inspection.latencyMs}ms) · ${res.inspection.issues.length} audit note(s).`,
      );
      if (recordSubagent) {
        onEvidenceSaved();
      }
    } catch (err) {
      report(err);
    } finally {
      setInspecting(false);
    }
  }

  function pushWebUrl(targetUrl: string) {
    const safe = sanitizePreviewUrl(targetUrl);
    if (!safe) {
      setStatusNote('Enter a valid http:// or https:// URL.');
      return;
    }
    setStatusNote('');
    setAddress(safe);
    setRenderMode('iframe');
    setWebLoading(true);
    setWebHistory((prev) => {
      const sliced = webHistoryIdx >= 0 ? prev.slice(0, webHistoryIdx + 1) : [];
      if (sliced[sliced.length - 1] === safe) {
        return sliced;
      }
      const next = [...sliced, safe];
      setWebHistoryIdx(next.length - 1);
      return next;
    });
    setWebFrameKey((k) => k + 1);
    void runLiveVerify(safe, false);
  }

  async function openTargetUrl(targetUrl: string) {
    setStatusNote('');
    if (!browser) {
      pushWebUrl(targetUrl);
      return;
    }
    const safe = sanitizePreviewUrl(targetUrl);
    if (!safe) {
      setStatusNote('Enter a valid http:// or https:// URL.');
      return;
    }
    setAddress(safe);
    setOpening(true);
    try {
      await browser.navigate(safe);
      void runLiveVerify(safe, false);
    } catch (reason) {
      report(reason);
    } finally {
      setOpening(false);
    }
  }

  async function toggleAgent() {
    if (!browser) return;
    setStatusNote('');
    setChangingAccess(true);
    try {
      if (access) {
        await browser.disableAgent();
        setAccess(undefined);
      } else {
        setAccess(await browser.enableAgent());
      }
    } catch (reason) {
      report(reason);
    } finally {
      setChangingAccess(false);
    }
  }

  useEffect(() => {
    if (!browser) return;
    const unsubscribe = browser.onState(setState);
    return () => {
      unsubscribe();
      void browser.close().catch(() => undefined);
    };
  }, [browser]);

  useEffect(() => {
    const element = viewport.current;
    if (!browser || !element) return;
    const update = () => {
      const { x, y, width, height } = element.getBoundingClientRect();
      void browser.layout(obscured ? null : { x, y, width, height }).catch(report);
    };
    const observer = new ResizeObserver(update);
    observer.observe(element);
    observer.observe(document.documentElement);
    window.addEventListener('resize', update);
    update();
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', update);
    };
  }, [browser, obscured, clickToFixOpen, auditOpen, isFullscreen]);

  useEffect(() => {
    if (!initialUrl) return;
    const safe = sanitizePreviewUrl(initialUrl);
    if (!safe) return;
    if (!browser) {
      setAddress(safe);
      setRenderMode('iframe');
      setWebLoading(true);
      setWebHistory((prev) => {
        if (prev[webHistoryIdx] === safe) return prev;
        const next = [...prev.slice(0, Math.max(0, webHistoryIdx + 1)), safe];
        setWebHistoryIdx(next.length - 1);
        return next;
      });
      setWebFrameKey((k) => k + 1);
      void runLiveVerify(safe, false);
      return;
    }
    setAddress(safe);
    void browser.navigate(safe).catch((err: unknown) =>
      setStatusNote(err instanceof Error ? err.message : String(err)),
    );
    void runLiveVerify(safe, false);
  }, [browser, initialUrl, initialUrlSeq]);

  useEffect(() => {
    if (state.url) setAddress(state.url);
  }, [state.url]);

  async function handleNavigateSubmit(event: FormEvent) {
    event.preventDefault();
    await openTargetUrl(address);
  }

  function inspectSameOriginDom() {
    setStatusNote('');
    const frame = iframeRef.current;
    if (!frame) return;
    try {
      const doc = frame.contentDocument;
      if (!doc) {
        setStatusNote('Cross-origin preview blocks direct DOM read — use Live Verify or describe element below.');
        setClickToFixOpen(true);
        return;
      }
      const activeEl =
        (doc.activeElement && doc.activeElement !== doc.body ? doc.activeElement : null) ||
        doc.querySelector('main h1, main button, h1, button, form, [role="main"]') ||
        doc.body;
      if (!activeEl) {
        setStatusNote('No inspectable DOM element detected in the preview frame.');
        return;
      }
      const tag = activeEl.tagName.toLowerCase();
      const idPart = activeEl.id ? `#${activeEl.id}` : '';
      const clsList =
        typeof activeEl.className === 'string'
          ? activeEl.className
              .trim()
              .split(/\s+/)
              .filter(Boolean)
              .slice(0, 3)
              .map((c) => `.${c}`)
              .join('')
          : '';
      const win = frame.contentWindow;
      const styles = win ? win.getComputedStyle(activeEl) : null;
      const rect = activeEl.getBoundingClientRect();
      const cssSummary = styles
        ? `${Math.round(rect.width)}x${Math.round(rect.height)}px · font=${styles.fontSize} · color=${styles.color} · bg=${styles.backgroundColor}`
        : `${Math.round(rect.width)}x${Math.round(rect.height)}px`;
      const snippet = (activeEl.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 60);
      setFixTargetHint(`<${tag}${idPart}${clsList}>${snippet ? ` "${snippet}"` : ''} (${cssSummary})`);
      setClickToFixOpen(true);
      setStatusNote(`Inspected ${tag}${idPart}${clsList} (${win?.innerWidth ?? 0}x${win?.innerHeight ?? 0}).`);
    } catch {
      setStatusNote('Cross-origin preview blocks direct DOM inspection — use Live Verify or describe element below.');
      setClickToFixOpen(true);
    }
  }

  function sendAuditToComposer() {
    if (!audit) return;
    const summary = [
      `[Live Browser Production Verifier Audit] ${audit.finalUrl}`,
      `HTTP ${audit.statusCode} (${audit.latencyMs}ms) · Title: "${audit.title || 'missing'}"`,
      `Meta Description: ${audit.metaDescription ? 'present' : 'missing'} · robots.txt: HTTP ${audit.robotsTxtStatus ?? 'n/a'}`,
      `Images: ${audit.imageAudit.total} total (${audit.imageAudit.missingAlt} missing alt, ${audit.imageAudit.placeholderSuspects.length} placeholder suspect(s))`,
      audit.issues.length > 0
        ? `Findings:\n${audit.issues.map((i) => `- [${i.severity.toUpperCase()}] ${i.message}`).join('\n')}`
        : 'Findings: 0 issues detected.',
    ].join('\n');
    onUseSelection({ url: audit.finalUrl, text: summary });
    setStatusNote('Live Browser audit attached to Agent Composer.');
  }

  const canWebBack = !browser && webHistoryIdx > 0;
  const canWebForward = !browser && webHistoryIdx >= 0 && webHistoryIdx < webHistory.length - 1;
  const quickPresets = [
    { label: 'Current App', url: typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000' },
    { label: 'localhost:3000', url: 'http://localhost:3000' },
    { label: 'localhost:5173', url: 'http://localhost:5173' },
    { label: 'localhost:8080', url: 'http://localhost:8080' },
  ];

  return (
    <div className="kp-ag-browser" role="region" aria-label="Kepler Embedded Browser">
      {/* Unified Browser Chrome Bar */}
      <div className="kp-ag-browser-bar">
        <div className="kp-ag-browser-nav">
          {onBackToLauncher && (
            <button
              type="button"
              className="ag-icon-btn kp-ag-browser-btn"
              onClick={onBackToLauncher}
              aria-label="Back to right panel launcher"
              title="Back to Launcher"
            >
              <ChevronLeft size={15} />
            </button>
          )}
          <button
            type="button"
            className="ag-icon-btn kp-ag-browser-btn"
            aria-label="Browser back"
            title="Back"
            disabled={browser ? !state.canGoBack : !canWebBack}
            onClick={() => {
              if (browser) {
                void browser.action('back').catch(report);
              } else if (canWebBack) {
                const nextIdx = webHistoryIdx - 1;
                setWebHistoryIdx(nextIdx);
                setAddress(webHistory[nextIdx] || '');
                setWebLoading(true);
                setWebFrameKey((k) => k + 1);
              }
            }}
          >
            <ArrowLeft size={14} />
          </button>
          <button
            type="button"
            className="ag-icon-btn kp-ag-browser-btn"
            aria-label="Browser forward"
            title="Forward"
            disabled={browser ? !state.canGoForward : !canWebForward}
            onClick={() => {
              if (browser) {
                void browser.action('forward').catch(report);
              } else if (canWebForward) {
                const nextIdx = webHistoryIdx + 1;
                setWebHistoryIdx(nextIdx);
                setAddress(webHistory[nextIdx] || '');
                setWebLoading(true);
                setWebFrameKey((k) => k + 1);
              }
            }}
          >
            <ArrowRight size={14} />
          </button>
          <button
            type="button"
            className="ag-icon-btn kp-ag-browser-btn"
            aria-label={isBusyLoading ? 'Stop loading' : 'Reload page'}
            title={isBusyLoading ? 'Stop' : 'Reload'}
            disabled={!activeUrl && !isBusyLoading}
            onClick={() => {
              if (browser) {
                void browser.action(state.loading ? 'stop' : 'reload').catch(report);
              } else if (webUrl) {
                if (webLoading) setWebLoading(false);
                else {
                  setWebLoading(true);
                  setWebFrameKey((k) => k + 1);
                  void runLiveVerify(webUrl, false);
                }
              }
            }}
          >
            {isBusyLoading ? <Square size={12} /> : <RotateCw size={13} />}
          </button>
        </div>

        <form className="kp-ag-browser-omni" onSubmit={(e) => void handleNavigateSubmit(e)}>
          <label htmlFor={inputId} className="kp-sr-only">
            Browser URL
          </label>
          <span className="kp-ag-browser-omni-ico" aria-hidden="true">
            {isHttpsUrl(activeUrl) ? <Lock size={12} /> : <Globe2 size={13} />}
          </span>
          <input
            id={inputId}
            type="text"
            autoComplete="off"
            spellCheck={false}
            placeholder="Enter URL (e.g. https://example.com or localhost:3000)"
            value={address}
            onChange={(e) => setAddress(e.target.value)}
          />
          {address && (
            <button
              type="button"
              className="kp-ag-omni-clear"
              aria-label="Clear URL"
              onClick={() => setAddress('')}
            >
              <X size={12} />
            </button>
          )}
        </form>

        <div className="kp-ag-browser-tools">
          <button
            type="button"
            className={`kp-ag-micro-action ${auditOpen ? 'active' : ''}`}
            disabled={inspecting || (!activeUrl && !address.trim())}
            title="Run Live Browser Production Verifier (HTTP, SEO, robots.txt, image hygiene)"
            onClick={() => void runLiveVerify(activeUrl || address, true)}
          >
            <ShieldCheck size={12} aria-hidden="true" />
            <span>{inspecting ? 'Verifying…' : 'Live Verify'}</span>
          </button>

          {!browser && webUrl && (
            <div className="kp-ag-viewport-group" role="group" aria-label="Render mode">
              <button
                type="button"
                className={`ag-icon-btn kp-ag-browser-btn ${renderMode === 'iframe' ? 'active' : ''}`}
                title="Embedded Iframe"
                aria-label="Iframe view"
                aria-pressed={renderMode === 'iframe'}
                onClick={() => setRenderMode('iframe')}
              >
                <Globe2 size={13} />
              </button>
              <button
                type="button"
                className={`ag-icon-btn kp-ag-browser-btn ${renderMode === 'snapshot' ? 'active' : ''}`}
                title="Live DOM Snapshot (works when site sets X-Frame-Options: DENY)"
                aria-label="Live DOM Snapshot view"
                aria-pressed={renderMode === 'snapshot'}
                onClick={() => setRenderMode('snapshot')}
              >
                <FileSearch size={13} />
              </button>
            </div>
          )}

          {!browser && renderMode === 'iframe' && (
            <div className="kp-ag-viewport-group" role="group" aria-label="Preview viewport size">
              <button
                type="button"
                className={`ag-icon-btn kp-ag-browser-btn ${viewportPreset === 'desktop' ? 'active' : ''}`}
                aria-label="Desktop viewport"
                aria-pressed={viewportPreset === 'desktop'}
                title="Desktop (100%)"
                onClick={() => setViewportPreset('desktop')}
              >
                <Monitor size={13} />
              </button>
              <button
                type="button"
                className={`ag-icon-btn kp-ag-browser-btn ${viewportPreset === 'tablet' ? 'active' : ''}`}
                aria-label="Tablet viewport"
                aria-pressed={viewportPreset === 'tablet'}
                title="Tablet (768px)"
                onClick={() => setViewportPreset('tablet')}
              >
                <Tablet size={13} />
              </button>
              <button
                type="button"
                className={`ag-icon-btn kp-ag-browser-btn ${viewportPreset === 'mobile' ? 'active' : ''}`}
                aria-label="Mobile viewport"
                aria-pressed={viewportPreset === 'mobile'}
                title="Mobile (390px)"
                onClick={() => setViewportPreset('mobile')}
              >
                <Smartphone size={13} />
              </button>
            </div>
          )}

          <button
            type="button"
            className={`ag-icon-btn kp-ag-browser-btn ${clickToFixOpen ? 'active' : ''}`}
            aria-label="Annotate visual fix"
            aria-pressed={clickToFixOpen}
            disabled={!activeUrl}
            title="Click-to-Fix · Send element feedback to agent"
            onClick={() => {
              if (browser && sessionLabel) {
                setStatusNote('');
                void browser.selection().then(onUseSelection).catch(report);
              } else {
                setClickToFixOpen((v) => !v);
              }
            }}
          >
            <Crosshair size={14} />
          </button>

          {activeUrl && (
            <a
              href={activeUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="ag-icon-btn kp-ag-browser-btn"
              aria-label="Open URL in new tab"
              title="Open externally"
            >
              <ExternalLink size={13} />
            </a>
          )}

          {onToggleFullscreen && (
            <button
              type="button"
              className="ag-icon-btn kp-ag-browser-btn"
              onClick={onToggleFullscreen}
              aria-label={isFullscreen ? 'Restore browser split size' : 'Maximize browser'}
              title={isFullscreen ? 'Restore size' : 'Maximize'}
            >
              {isFullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
            </button>
          )}

          <button
            type="button"
            className="ag-icon-btn kp-ag-browser-btn"
            onClick={onClose}
            aria-label="Close browser"
            title="Close browser"
          >
            <PanelRightClose size={14} />
          </button>
        </div>
      </div>

      {isBusyLoading && <div className="kp-ag-browser-progress" aria-hidden="true" />}

      {/* Viewport Area */}
      {browser ? (
        <div className="vdo-browser-viewport kp-ag-browser-viewport" ref={viewport}>
          {!state.url && (
            <div className="kp-ag-browser-empty">
              <div className="kp-ag-browser-empty-ico">
                <Globe2 size={22} aria-hidden="true" />
              </div>
              <h3>Kepler Browser</h3>
              <p>Enter a URL above or launch a local target for Live Browser Verification, Chrome DevTools MCP, and visual QA.</p>
              <div className="kp-ag-browser-presets">
                {quickPresets.map((p) => (
                  <button
                    key={p.label}
                    type="button"
                    className="kp-ag-preset-chip cc-mono"
                    onClick={() => void openTargetUrl(p.url)}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="kp-ag-browser-stage" data-preset={viewportPreset}>
          {webUrl ? (
            renderMode === 'snapshot' && audit ? (
              <div className="kp-ag-dom-snapshot">
                <div className="kp-ag-dom-snap-head">
                  <div>
                    <div className="kp-ag-dom-snap-title">{audit.title || audit.finalUrl}</div>
                    <div className="kp-ag-dom-snap-url cc-mono">{audit.finalUrl}</div>
                  </div>
                  <div className="kp-ag-dom-snap-metrics cc-mono cc-num">
                    <span className={audit.ok ? 'ok' : 'err'}>HTTP {audit.statusCode}</span>
                    <span>{audit.latencyMs}ms</span>
                    <span>{audit.imageAudit.total} imgs</span>
                    <span>{audit.linkCount} links</span>
                  </div>
                </div>
                {audit.iframeBlocked && (
                  <div className="kp-ag-dom-snap-banner">
                    <AlertTriangle size={13} aria-hidden="true" />
                    <span>
                      Target host restricts iframe embedding ({audit.framePolicyHeader || 'X-Frame-Options'}). Displaying Live DOM Snapshot &amp; SEO/Accessibility telemetry.
                    </span>
                  </div>
                )}
                {audit.metaDescription && (
                  <div className="kp-ag-dom-snap-block">
                    <div className="kp-ag-dom-snap-label">Meta Description</div>
                    <p>{audit.metaDescription}</p>
                  </div>
                )}
                {audit.headings.length > 0 && (
                  <div className="kp-ag-dom-snap-block">
                    <div className="kp-ag-dom-snap-label">Document Headings ({audit.headings.length})</div>
                    <ul className="kp-ag-dom-headings">
                      {audit.headings.slice(0, 14).map((h, idx) => (
                        <li key={`${h.level}-${idx}`} data-level={h.level}>
                          <span className="cc-mono">{h.level.toUpperCase()}</span>
                          <span>{h.text}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                <div className="kp-ag-dom-snap-block">
                  <div className="kp-ag-dom-snap-label">Rendered Text Snapshot</div>
                  <pre className="kp-ag-dom-snap-pre">{audit.visibleTextPreview || '(Empty text body)'}</pre>
                </div>
              </div>
            ) : (
              <div className={`kp-ag-browser-frame-shell preset-${viewportPreset}`}>
                {viewportPreset !== 'desktop' && (
                  <div className="kp-ag-frame-ruler cc-mono">
                    <span>{viewportPreset === 'mobile' ? 'Mobile · 390px' : 'Tablet · 768px'}</span>
                    <span>{new URL(webUrl).host}</span>
                  </div>
                )}
                <iframe
                  ref={iframeRef}
                  key={`${webUrl}-${webFrameKey}`}
                  src={webUrl}
                  title="Kepler Embedded Live Browser"
                  className="kp-ag-browser-iframe"
                  sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"
                  referrerPolicy="no-referrer"
                  onLoad={() => setWebLoading(false)}
                />
              </div>
            )
          ) : (
            <div className="kp-ag-browser-empty">
              <div className="kp-ag-browser-empty-ico">
                <Globe2 size={22} aria-hidden="true" />
              </div>
              <h3>Kepler Browser</h3>
              <p>
                Inspect any local dev server or production URL with Live Browser Verifier, DOM Snapshot fallback, and Chrome DevTools MCP.
              </p>
              <div className="kp-ag-browser-presets">
                {quickPresets.map((p) => (
                  <button
                    key={p.label}
                    type="button"
                    className="kp-ag-preset-chip cc-mono"
                    onClick={() => void openTargetUrl(p.url)}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Collapsible Live Browser Production Verifier Audit Drawer */}
      {auditOpen && audit && (
        <section className="kp-ag-browser-audit" aria-label="Live Browser Verifier audit">
          <div className="kp-ag-browser-audit-head">
            <div className="kp-ag-browser-audit-title">
              {audit.ok ? (
                <CheckCircle2 size={13} className="ok" aria-hidden="true" />
              ) : (
                <AlertTriangle size={13} className="err" aria-hidden="true" />
              )}
              <span>Live Browser Verifier</span>
              <span className="cc-mono cc-num">HTTP {audit.statusCode} · {audit.latencyMs}ms</span>
              <span className="cc-mono">robots.txt: {audit.robotsTxtStatus ?? 'n/a'}</span>
            </div>
            <div className="kp-ag-browser-audit-actions">
              <button type="button" className="kp-ag-micro-action" onClick={sendAuditToComposer}>
                <Send size={11} aria-hidden="true" />
                <span>Send Audit</span>
              </button>
              <button
                type="button"
                className="ag-icon-btn kp-ag-browser-btn"
                aria-label="Close audit drawer"
                onClick={() => setAuditOpen(false)}
              >
                <X size={12} />
              </button>
            </div>
          </div>
          <div className="kp-ag-browser-audit-body">
            {audit.issues.length === 0 ? (
              <div className="kp-ag-browser-audit-ok">
                All baseline checks passed (Title, Meta Description, Images alt text, zero placeholders).
              </div>
            ) : (
              <ul className="kp-ag-browser-audit-issues">
                {audit.issues.map((issue, idx) => (
                  <li key={idx} data-severity={issue.severity}>
                    <span className="cc-mono">{issue.severity.toUpperCase()}</span>
                    <span>{issue.message}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
      )}

      {/* Compact Agent / QA Footer Strip */}
      <footer className="kp-ag-browser-footer">
        {browser ? (
          <>
            <div className="kp-ag-browser-footer-row">
              <div className="kp-ag-browser-footer-actions">
                <button
                  type="button"
                  className="kp-ag-micro-action"
                  disabled={!state.url || state.loading || !sessionLabel}
                  onClick={() => {
                    setStatusNote('');
                    void browser.selection().then(onUseSelection).catch(report);
                  }}
                >
                  <Crosshair size={12} />
                  <span>Attach selection</span>
                </button>
                <button
                  type="button"
                  className={`kp-ag-micro-action ${access ? 'active' : ''}`}
                  aria-pressed={!!access}
                  disabled={changingAccess || (!access && (!canEnableAgent || state.loading))}
                  onClick={() => void toggleAgent()}
                >
                  <span>{access ? 'Agent enabled' : 'Allow local agent'}</span>
                </button>
                {access && (
                  <>
                    <button
                      type="button"
                      className="kp-ag-micro-action"
                      onClick={() => {
                        const config = JSON.stringify(
                          { command: 'node', args: [access.mcpScriptPath, access.configPath] },
                          null,
                          2,
                        );
                        void navigator.clipboard
                          .writeText(config)
                          .then(() => setStatusNote('Browser MCP configuration copied.'), report);
                      }}
                    >
                      <span>Copy MCP</span>
                    </button>
                    <button
                      type="button"
                      className="kp-ag-micro-action"
                      disabled={!sessionLabel}
                      onClick={() => onUseAgent(access.configPath)}
                    >
                      <span>Attach tools</span>
                    </button>
                  </>
                )}
              </div>

              {sessionId && (
                <div className="kp-ag-browser-footer-actions">
                  <select
                    aria-label="Observed result"
                    className="kp-ag-mini-select"
                    value={outcome ?? ''}
                    disabled={savingEvidence}
                    onChange={(e) => {
                      const value = e.target.value;
                      setOutcome(value === 'pass' || value === 'fail' ? value : undefined);
                    }}
                  >
                    <option value="">Screenshot only</option>
                    <option value="pass">Passed</option>
                    <option value="fail">Failed</option>
                  </select>
                  {(['before', 'after'] as const).map((phase) => (
                    <button
                      key={phase}
                      type="button"
                      className="kp-ag-micro-action"
                      disabled={savingEvidence || !state.url || state.loading}
                      onClick={() => {
                        setSavingEvidence(true);
                        void browser
                          .saveEvidence(sessionId, { phase, outcome, baseCommitSha })
                          .then(() => {
                            onEvidenceSaved();
                            setStatusNote(`Saved ${phase} screenshot to Review.`);
                          })
                          .catch(report)
                          .finally(() => setSavingEvidence(false));
                      }}
                    >
                      <span>{phase === 'before' ? 'Save Before' : 'Save After'}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div className="kp-ag-browser-status" role="status">
              {statusNote ||
                state.error ||
                (state.loading
                  ? 'Loading page…'
                  : access
                    ? 'Local browser MCP agent connected.'
                    : sessionLabel
                      ? `Linked to Herdr pane ${sessionLabel}`
                      : 'Tip: enter any localhost or HTTPS URL above.')}
            </div>
          </>
        ) : (
          <>
            <div className="kp-ag-browser-footer-row">
              <div className="kp-ag-browser-footer-actions">
                <button
                  type="button"
                  className="kp-ag-micro-action"
                  disabled={!webUrl}
                  title="Read active element tag, classes, and computed CSS on same-origin previews"
                  onClick={inspectSameOriginDom}
                >
                  <ScanSearch size={12} />
                  <span>Inspect DOM</span>
                </button>
                <button
                  type="button"
                  className={`kp-ag-micro-action ${clickToFixOpen ? 'active' : ''}`}
                  disabled={!webUrl}
                  onClick={() => setClickToFixOpen((v) => !v)}
                >
                  <Crosshair size={12} />
                  <span>{clickToFixOpen ? 'Hide Annotator' : 'Annotate Fix'}</span>
                </button>
                {audit && (
                  <button
                    type="button"
                    className={`kp-ag-micro-action ${auditOpen ? 'active' : ''}`}
                    onClick={() => setAuditOpen((v) => !v)}
                  >
                    <ShieldCheck size={12} />
                    <span>{auditOpen ? 'Hide Audit' : `Audit (${audit.issues.length})`}</span>
                  </button>
                )}
              </div>
              <span className="kp-ag-browser-status" role="status">
                {chromeMcp?.installed && (
                  <span className="kp-ag-chrome-mcp-tag cc-mono" title={chromeMcp.command}>
                    <Plug size={11} aria-hidden="true" />
                    <span>Chrome MCP ({chromeMcp.status})</span>
                  </span>
                )}
                <span>{statusNote || (webUrl ? 'Live preview ready' : 'Enter a URL or localhost preset')}</span>
              </span>
            </div>

            {clickToFixOpen && webUrl && (
              <form
                className="kp-ag-browser-fix-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  const note = fixNote.trim();
                  if (!note) return;
                  const target = fixTargetHint.trim();
                  const summary = target ? `[Click-to-Fix target: ${target}] ${note}` : `[Click-to-Fix] ${note}`;
                  onUseSelection({ url: webUrl, text: summary });
                  setFixTargetHint('');
                  setFixNote('');
                  setClickToFixOpen(false);
                  setStatusNote('Visual fix attached to Agent Composer.');
                }}
              >
                <input
                  className="cc-input"
                  style={{ fontSize: 12 }}
                  placeholder="Element or selector (e.g. header CTA, sidebar card)…"
                  value={fixTargetHint}
                  onChange={(e) => setFixTargetHint(e.target.value)}
                />
                <div style={{ display: 'flex', gap: 6 }}>
                  <input
                    className="cc-input"
                    style={{ fontSize: 12, flex: 1 }}
                    placeholder="Describe the UI or layout fix for the agent…"
                    required
                    value={fixNote}
                    onChange={(e) => setFixNote(e.target.value)}
                    autoFocus
                  />
                  <button type="submit" className="cc-btn cc-btn-primary cc-btn-sm">
                    <Send size={12} />
                  </button>
                </div>
              </form>
            )}
          </>
        )}
      </footer>
    </div>
  );
}
