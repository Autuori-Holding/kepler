import { app, shell, BrowserWindow, WebContentsView, session, nativeImage, type Rectangle, type Session, type WebContents } from 'electron';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isPreviewLoopback, previewUrl, type BrowserReviewEvidence, type WorkspaceBrowserState } from '../shared/workspaceBrowser';
import { appHome, ipcHandle } from './guard';
import { openBrowserAgent } from './browserAgent';
import { browserPageActionSource, parseBrowserPageAction } from './browserAgentPage';

const previewSessions = new WeakSet<Session>();
export const isWorkspacePreview = (contents: WebContents): boolean => previewSessions.has(contents.session);

export function registerWorkspaceBrowser(isMain: (window: BrowserWindow | null) => boolean): void {
  const panes = new Map<number, ReturnType<typeof createPane>>();

  function evidenceDirectory(id: unknown): string {
    if (typeof id !== 'string' || !/^hs-[a-zA-Z0-9-]{1,60}$/.test(id)) throw new Error('Invalid mission.');
    return join(app.getPath('userData'), 'browser-evidence', id);
  }

  function createPane(owner: BrowserWindow, host: WebContents) {
    const storage = session.fromPartition(`vdo-preview-${randomUUID()}`, { cache: false });
    previewSessions.add(storage);
    let origin: string | undefined;
    let visible = false;
    storage.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
    storage.setPermissionCheckHandler(() => false);
    storage.setDisplayMediaRequestHandler((_request, reply) => reply({}));
    storage.on('will-download', (event) => event.preventDefault());
    storage.webRequest.onBeforeRequest((request, reply) => {
      const url = new URL(request.url);
      const requestOrigin = url.origin.replace(/^ws(s?):/, 'http$1:');
      reply({ cancel: requestOrigin !== origin });
    });

    const view = new WebContentsView({
      webPreferences: {
        session: storage,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        devTools: false,
        navigateOnDragDrop: false,
        disableDialogs: true,
      },
    });
    const page = view.webContents;
    let error: string | null = null;
    let revision = 0;
    const publish = () => {
      if (host.isDestroyed() || page.isDestroyed()) return;
      host.send('workspace-browser:state', {
        url: previewUrl(page.getURL())?.href ?? '',
        loading: page.isLoadingMainFrame(),
        canGoBack: page.navigationHistory.canGoBack(),
        canGoForward: page.navigationHistory.canGoForward(),
        error,
      } satisfies WorkspaceBrowserState);
    };

    page.setWindowOpenHandler(() => ({ action: 'deny' }));
    page.on('will-frame-navigate', (event) => {
      if (previewUrl(event.url)?.origin !== origin) event.preventDefault();
    });
    page.on('will-redirect', (event) => {
      if (previewUrl(event.url)?.origin !== origin) event.preventDefault();
    });
    page.on('did-start-navigation', (event) => {
      if (event.isMainFrame && !event.isSameDocument) {
        revision++;
        error = null;
        publish();
      }
    });
    page.on('did-navigate-in-page', () => {
      revision++;
      publish();
    });
    page.on('did-stop-loading', publish);
    page.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
      if (!isMainFrame || code === -3) return;
      error = description;
      publish();
    });
    page.on('render-process-gone', () => {
      error = 'The preview renderer stopped. Reload the page to restart it.';
      publish();
    });

    const id = host.id;
    let agent: Awaited<ReturnType<typeof openBrowserAgent>> | undefined;
    let agentGeneration = 0;

    let capturing = false;
    async function captureEvidence(): Promise<Buffer> {
      if (capturing || !origin || !visible || page.isDestroyed() || page.isLoadingMainFrame() ||
          previewUrl(page.getURL())?.origin !== origin) {
        throw new Error('Wait for a visible page to finish loading.');
      }
      capturing = true;
      const current = revision;
      try {
        let image = await page.capturePage().catch(() => nativeImage.createEmpty());
        if (image.isEmpty()) {
          page.debugger.attach('1.3');
          try {
            const result = await page.debugger.sendCommand('Page.captureScreenshot', {
              format: 'png', fromSurface: true, captureBeyondViewport: false,
            }) as { data: string };
            image = nativeImage.createFromBuffer(Buffer.from(result.data, 'base64'));
          } finally {
            if (!page.isDestroyed() && page.debugger.isAttached()) page.debugger.detach();
          }
        }
        if (image.isEmpty() || page.isDestroyed() || current !== revision) throw new Error('The preview changed. Capture again.');
        return (image.getSize().width > 1600 ? image.resize({ width: 1600 }) : image).toPNG();
      } finally {
        capturing = false;
      }
    }
    function disableAgent() {
      agentGeneration++;
      agent?.close();
      agent = undefined;
    }

    host.on('did-start-navigation', closeOnHostNavigation);
    function closeOnHostNavigation(event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) {
      if (event.isMainFrame && !event.isSameDocument) close();
    }
    function close() {
      if (!panes.delete(id)) return;
      disableAgent();
      host.removeListener('did-start-navigation', closeOnHostNavigation);
      host.removeListener('destroyed', close);
      if (!owner.isDestroyed()) owner.contentView.removeChildView(view);
      if (!page.isDestroyed()) page.close();
      void storage.clearStorageData().catch(() => undefined);
    }
    host.once('destroyed', close);
    view.setVisible(false);
    owner.contentView.addChildView(view);
    return {
      close,
      layout(bounds: unknown) {
        if (bounds === null) {
          visible = false;
          view.setVisible(false);
          return;
        }
        if (!bounds || typeof bounds !== 'object') throw new Error('Invalid preview bounds');
        const rect = bounds as Rectangle;
        if (![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)) {
          throw new Error('Invalid preview bounds');
        }
        const { width, height } = owner.getContentBounds();
        const zoom = host.getZoomFactor();
        const x = Math.max(0, Math.min(width, Math.round(rect.x * zoom)));
        const y = Math.max(0, Math.min(height, Math.round(rect.y * zoom)));
        const viewWidth = Math.max(0, Math.min(width - x, Math.round(rect.width * zoom)));
        const viewHeight = Math.max(0, Math.min(height - y, Math.round(rect.height * zoom)));
        view.setBounds({ x, y, width: viewWidth, height: viewHeight });
        visible = viewWidth > 0 && viewHeight > 0;
        view.setVisible(!!origin && visible);
      },
      async navigate(input: unknown) {
        const url = typeof input === 'string' ? previewUrl(input) : null;
        if (!url || url.origin === new URL(appHome()).origin) {
          throw new Error('Enter an HTTPS URL or an HTTP localhost URL outside the Kepler app.');
        }
        if (origin && origin !== url.origin) {
          throw new Error('Close and reopen Browser to preview a different origin.');
        }
        origin = url.origin;
        view.setVisible(visible);
        await page.loadURL(url.href);
      },
      action(action: unknown) {
        if (action === 'back' && page.navigationHistory.canGoBack()) page.navigationHistory.goBack();
        if (action === 'forward' && page.navigationHistory.canGoForward()) page.navigationHistory.goForward();
        if (action === 'reload' && origin) page.reload();
        if (action === 'stop') page.stop();
      },
      disableAgent,
      async captureReviewEvidence() {
        const url = new URL(page.getURL());
        const data = await captureEvidence();
        return { data, page: url.origin + url.pathname };
      },
      async enableAgent() {
        const url = previewUrl(page.getURL());
        if (!url || !isPreviewLoopback(url) || url.origin !== origin || page.isLoadingMainFrame()) {
          throw new Error('Load a localhost preview before giving an agent access.');
        }
        disableAgent();
        const generation = agentGeneration;
        const listener = await openBrowserAgent(async (request, saveScreenshot) => {
          if (generation !== agentGeneration || page.isDestroyed() || !visible || page.isLoadingMainFrame()) {
            throw new Error('The preview is paused or loading.');
          }
          if (previewUrl(page.getURL())?.origin !== origin) throw new Error('Preview origin changed');
          const action = parseBrowserPageAction(request);
          if (action.action === 'screenshot') {
            const png = await captureEvidence();
            if (generation !== agentGeneration) throw new Error('Browser access revoked');
            return { path: await saveScreenshot(png) };
          }
          return page.executeJavaScriptInIsolatedWorld(1001, [{ code: browserPageActionSource(action) }]);
        });
        if (generation !== agentGeneration) {
          listener.close();
          throw new Error('Browser access revoked');
        }
        agent = listener;
        const mcpScriptPath = app.isPackaged
          ? join(process.resourcesPath, 'vdo-tools', 'vdo-browser-mcp.mjs')
          : join(app.getAppPath(), 'scripts', 'vdo-browser-mcp.mjs');
        return { ...listener.access, mcpScriptPath };
      },
      async selection() {
        const current = revision;
        const url = previewUrl(page.getURL());
        if (!url || url.origin !== origin || page.isLoadingMainFrame()) throw new Error('Wait for a page to load.');
        const text: unknown = await page.executeJavaScriptInIsolatedWorld(1001, [{
          code: 'window.getSelection()?.toString().trim().slice(0, 2000) ?? ""',
        }]);
        if (current !== revision || page.isDestroyed()) throw new Error('The preview changed. Select the text again.');
        if (typeof text !== 'string' || !text) throw new Error('Select text in the preview first.');
        return { url: url.origin + url.pathname, text: text.slice(0, 2000) };
      },
    };
  }

  function ownerOf(sender: WebContents): BrowserWindow {
    const owner = BrowserWindow.fromWebContents(sender);
    if (!owner || !isMain(owner)) throw new Error('Browser is only available in the main window.');
    return owner;
  }

  ipcHandle('workspace-browser:layout', ({ sender }, bounds: unknown) => {
    const owner = ownerOf(sender);
    let pane = panes.get(sender.id);
    if (!pane && bounds !== null) {
      pane = createPane(owner, sender);
      panes.set(sender.id, pane);
    }
    pane?.layout(bounds);
  });
  ipcHandle('workspace-browser:navigate', ({ sender }, url: unknown) => {
    ownerOf(sender);
    const pane = panes.get(sender.id);
    if (!pane) throw new Error('Open the Browser panel first.');
    return pane.navigate(url);
  });
  ipcHandle('workspace-browser:action', ({ sender }, action: unknown) => panes.get(sender.id)?.action(action));
  ipcHandle('workspace-browser:selection', ({ sender }) => panes.get(sender.id)?.selection() ?? Promise.reject(new Error('Open the Browser panel first.')));
  ipcHandle('workspace-browser:enable-agent', ({ sender }) => panes.get(sender.id)?.enableAgent() ?? Promise.reject(new Error('Open the Browser panel first.')));
  ipcHandle('workspace-browser:disable-agent', ({ sender }) => panes.get(sender.id)?.disableAgent());
  ipcHandle('workspace-browser:evidence-save', async ({ sender }, sessionId: unknown, context: unknown) => {
    ownerOf(sender);
    const directory = evidenceDirectory(sessionId);
    const pane = panes.get(sender.id);
    if (!pane) throw new Error('Open the Browser panel first.');
    const { data, page } = await pane.captureReviewEvidence();
    const capturedAt = new Date();
    const file = `${capturedAt.getTime()}-${randomUUID()}.png`;
    const input = context && typeof context === 'object' ? context as Record<string, unknown> : {};
    const phase = input.phase === 'before' || input.phase === 'after' ? input.phase : undefined;
    const outcome = input.outcome === 'pass' || input.outcome === 'fail' ? input.outcome : undefined;
    const baseCommitSha = typeof input.baseCommitSha === 'string' && /^[a-f0-9]{40,64}$/.test(input.baseCommitSha)
      ? input.baseCommitSha : undefined;
    const evidence: BrowserReviewEvidence = { file, capturedAt: capturedAt.toISOString(), page, phase, outcome, baseCommitSha };
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(join(directory, `${file}.json`), JSON.stringify(evidence), { mode: 0o600, flag: 'wx' });
    await writeFile(join(directory, file), data, { mode: 0o600, flag: 'wx' });
    return file;
  });
  ipcHandle('workspace-browser:evidence-list', async ({ sender }, sessionId: unknown) => {
    ownerOf(sender);
    const directory = evidenceDirectory(sessionId);
    try {
      const files = (await readdir(directory)).filter((file) => /^\d{13}-[a-f0-9-]+\.png$/.test(file)).sort().reverse();
      return await Promise.all(files.map(async (file): Promise<BrowserReviewEvidence> => {
        try {
          const metadata = JSON.parse(await readFile(join(directory, `${file}.json`), 'utf8')) as BrowserReviewEvidence;
          if (metadata?.file === file) return metadata;
        } catch {
          // Older screenshots have no metadata file.
        }
        return { file, capturedAt: new Date(Number(file.slice(0, 13))).toISOString() };
      }));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  });
  ipcHandle('workspace-browser:evidence-reveal', ({ sender }, sessionId: unknown, file: unknown) => {
    ownerOf(sender);
    if (typeof file !== 'string' || !/^\d+-[a-f0-9-]+\.png$/.test(file)) throw new Error('Invalid screenshot.');
    shell.showItemInFolder(join(evidenceDirectory(sessionId), file));
  });
  ipcHandle('workspace-browser:close', ({ sender }) => panes.get(sender.id)?.close());
}
