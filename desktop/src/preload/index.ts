import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { ConfigState, MediaEvent, NavEvent, PairingStart, KeplerBridge, KeplerConfig } from '../shared/bridge';
import type { SetupStep } from '../shared/deploySetup';
import { applySwitchSeed, type SwitchSeed } from '../shared/devicePrefs';

const listen = <T>(channel: string, cb: (v: T) => void) => {
  const fn = (_e: IpcRendererEvent, v: T) => cb(v);
  ipcRenderer.on(channel, fn);
  return () => {
    ipcRenderer.removeListener(channel, fn);
  };
};

const bridge: KeplerBridge = {
  installWorkspaceUpdate: (version) => ipcRenderer.invoke('workspace-update:install', version),
  workspaceEditor: {
    compatibleEditor: (action) => ipcRenderer.invoke('workspace-editor:compatible-host', action),
    cloneGitHub: (slug) => ipcRenderer.invoke('workspace-editor:clone', slug),
    currentFolder: () => ipcRenderer.invoke('workspace-editor:current'),
    jobs: () => ipcRenderer.invoke('workspace-editor:jobs'),
    run: (command) => ipcRenderer.invoke('workspace-editor:run', command),
    stop: (id) => ipcRenderer.invoke('workspace-editor:stop', id),
    chooseRepository: () => ipcRenderer.invoke('workspace-editor:choose-repository'),
    openFolder: (hint) => ipcRenderer.invoke('workspace-editor:open', hint),
    list: (path) => ipcRenderer.invoke('workspace-editor:list', path),
    create: (path) => ipcRenderer.invoke('workspace-editor:create', path),
    search: (query) => ipcRenderer.invoke('workspace-editor:search', query),
    read: (path) => ipcRenderer.invoke('workspace-editor:read', path),
    save: (file) => ipcRenderer.invoke('workspace-editor:save', file),
    diff: () => ipcRenderer.invoke('workspace-editor:diff'),
    git: (action) => ipcRenderer.invoke('workspace-editor:git', action),
    startShell: (cols, rows) => ipcRenderer.invoke('workspace-editor:shell-start', cols, rows),
    readShell: (id) => ipcRenderer.invoke('workspace-editor:shell-read', id),
    writeShell: (id, text) => ipcRenderer.invoke('workspace-editor:shell-write', id, text),
    resizeShell: (id, cols, rows) => ipcRenderer.invoke('workspace-editor:shell-resize', id, cols, rows),
    closeShell: (id) => ipcRenderer.invoke('workspace-editor:shell-close', id),
    definition: (path, text, line, character) => ipcRenderer.invoke('workspace-editor:language', path, text, line, character, 'definition'),
    suggest: (path, text, line, character) => ipcRenderer.invoke('workspace-editor:language', path, text, line, character),
  },
  requestCommandCenter: (input) => ipcRenderer.invoke('command-center:request', input),
  browserSignIn: () => ipcRenderer.invoke('command-center:browser-sign-in') as Promise<{ token: string }>,
  // The listener is in place before the invoke, so no first chunk can arrive before the window is listening.
  streamCommandCenter: async (input, onEvent) => {
    const off = listen<{ id: string; chunk?: string; done?: boolean; error?: string; status?: number; text?: string }>(
      'command-center:stream:event',
      (event) => {
        if (event.id === input.id) onEvent(event);
      },
    );
    try {
      return await ipcRenderer.invoke('command-center:stream', input);
    } finally {
      off();
    }
  },
  cancelCommandCenterStream: (id) => ipcRenderer.send('command-center:stream:cancel', id),
  transcribeVoiceSegment: (wavBase64) => ipcRenderer.invoke('voice:transcribe', wavBase64),
  workspaceBrowser: {
    layout: (bounds) => ipcRenderer.invoke('workspace-browser:layout', bounds),
    navigate: (url) => ipcRenderer.invoke('workspace-browser:navigate', url),
    action: (action) => ipcRenderer.invoke('workspace-browser:action', action),
    saveEvidence: (id, context) => ipcRenderer.invoke('workspace-browser:evidence-save', id, context),
    listEvidence: (id) => ipcRenderer.invoke('workspace-browser:evidence-list', id),
    revealEvidence: (id, file) => ipcRenderer.invoke('workspace-browser:evidence-reveal', id, file),
    selection: () => ipcRenderer.invoke('workspace-browser:selection'),
    enableAgent: () => ipcRenderer.invoke('workspace-browser:enable-agent'),
    disableAgent: () => ipcRenderer.invoke('workspace-browser:disable-agent'),
    close: () => ipcRenderer.invoke('workspace-browser:close'),
    onState: (callback) => listen('workspace-browser:state', callback),
  },
  isMac: process.platform === 'darwin',
  os: process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'windows' : 'linux',
  wayland: process.platform === 'linux' && (process.env.XDG_SESSION_TYPE === 'wayland' || !!process.env.WAYLAND_DISPLAY),
  getConfig: () => ipcRenderer.invoke('config:get') as Promise<ConfigState>,
  saveConfig: (patch: Partial<KeplerConfig>) => ipcRenderer.invoke('config:set', patch) as Promise<ConfigState>,
  onConfig: (cb) => listen('config:changed', cb),
  onNav: (cb) => listen<NavEvent>('nav', cb),
  openMain: (nav) => ipcRenderer.send('win:open-main', nav ?? null),
  openQuickAdd: () => ipcRenderer.send('quick:open'),
  hideWindow: () => ipcRenderer.send('win:hide'),
  onHidden: (cb) => listen('win:hidden', cb),
  resizeWindow: (height) => ipcRenderer.send('win:resize', height),
  fitFlight: (room) => ipcRenderer.send('win:flight', room),
  shareUndo: (entries) => ipcRenderer.send('undo:share', entries),
  onMedia: (cb) => listen<MediaEvent>('media', cb),
  onWake: (cb) => listen('power:wake', cb),
  revealFile: (path) => ipcRenderer.send('media:reveal', path),
  copyMedia: (url, kind, x, y) => ipcRenderer.send('media:copy', { url, kind, x, y }),
  downloadMedia: (url, kind) => ipcRenderer.send('media:download', { url, kind }),
  putFile: async (url, type, data, id, onProgress) => {
    const off = id && onProgress ? listen<{ id: string; sent: number; total: number }>('upload:progress', (p) => p.id === id && onProgress(p.sent, p.total)) : undefined;
    try {
      return (await ipcRenderer.invoke('upload:put', { url, type, data, id })) as { ok: boolean; status: number };
    } finally {
      off?.();
    }
  },
  cancelPut: (id) => ipcRenderer.send('upload:cancel', id),
  authToken: (force) => ipcRenderer.invoke('auth:token', force) as Promise<string | null>,
  signIn: (input) => ipcRenderer.invoke('auth:signIn', input) as ReturnType<KeplerBridge['signIn']>,
  finishSignIn: () => ipcRenderer.invoke('auth:finish') as Promise<string | null>,
  cancelSignIn: () => ipcRenderer.invoke('auth:cancel') as Promise<void>,
  checkServer: (url) => ipcRenderer.invoke('auth:checkServer', url) as ReturnType<KeplerBridge['checkServer']>,
  setUpDeployment: (input) => ipcRenderer.invoke('setup:deploy', input) as Promise<string | null>,
  onSetupStep: (cb) => listen<SetupStep>('setup:step', cb),
  signOut: () => ipcRenderer.invoke('auth:signOut') as Promise<void>,
  startPairing: () => ipcRenderer.invoke('pairing:start') as Promise<PairingStart>,
  switchAccount: (id) => ipcRenderer.invoke('accounts:switch', id) as Promise<void>,
  addAccount: (input) => ipcRenderer.invoke('accounts:add', input) as ReturnType<KeplerBridge['addAccount']>,
  signOutAccount: (id) => ipcRenderer.invoke('accounts:signOut', id) as Promise<void>,
  openFile: (name, from) => ipcRenderer.invoke('file:open', typeof from === 'string' ? { name, url: from } : { name, data: from }) as Promise<string | null>,
  readMarkdownFile: (path) => ipcRenderer.invoke('mdfile:read', path) as ReturnType<KeplerBridge['readMarkdownFile']>,
  writeMarkdownFile: (path, text, base) => ipcRenderer.invoke('mdfile:write', { path, text, base }) as ReturnType<KeplerBridge['writeMarkdownFile']>,
  watchMarkdownFile: (path, cb) => {
    const off = listen<{ path: string; text: string | null; mtime: number }>('mdfile:changed', (file) => file.path === path && cb({ text: file.text, mtime: file.mtime }));
    ipcRenderer.send('mdfile:watch', path);
    return () => { off(); ipcRenderer.send('mdfile:unwatch', path); };
  },
  revealMarkdownFile: (path) => ipcRenderer.send('mdfile:reveal', path),
  restartToUpdate: () => ipcRenderer.send('app:restart'),
  readPdf: (url) => ipcRenderer.invoke('file:pdf', url) as Promise<ArrayBuffer | null>,
  downloadFile: (name, from) => ipcRenderer.invoke('file:download', typeof from === 'string' ? { name, url: from } : { name, data: from }) as Promise<{ path: string; name: string } | { error: string }>,
};

// A switch to another account carries the Mac's own display prefs into that account's storage before the page reads it,
// once per switch, so a window opened later keeps what was changed since.
try {
  applySwitchSeed(ipcRenderer.sendSync('accounts:seed') as SwitchSeed, localStorage);
} catch {}

contextBridge.exposeInMainWorld('kepler', bridge);
