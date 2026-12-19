import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { KeplerBridge } from '../shared/bridge';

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
    cloneRepository: (slug) => ipcRenderer.invoke('workspace-editor:clone', slug),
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
    suggest: (path, text, line, character) => ipcRenderer.invoke('workspace-editor:language', path, text, line, character, 'suggest'),
  },
  requestCommandCenter: (input) => ipcRenderer.invoke('command-center:request', input),
  browserSignIn: () => ipcRenderer.invoke('command-center:browser-sign-in') as Promise<{ token: string }>,
  sessionVault: {
    load: () => ipcRenderer.invoke('session-vault:load') as Promise<string | null>,
    save: (token) => ipcRenderer.invoke('session-vault:save', token) as Promise<boolean>,
    clear: () => ipcRenderer.invoke('session-vault:clear') as Promise<void>,
  },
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
};

contextBridge.exposeInMainWorld('kepler', bridge);
