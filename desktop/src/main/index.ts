import { app, BrowserWindow, Menu, session } from 'electron';
import { join, sep } from 'node:path';
import { APP_PAGE, registerAppScheme, serveApp } from './appProtocol';
import { registerCommandCenterApi } from './commandCenterApi';
import { adoptRuntimeCredential } from './controlPlaneCredential';
import { devServer, devToolsAllowed, guardWindows, refuseDebugSwitches } from './guard';
import { registerVerifiedAppImageUpdate } from './verifiedAppImageUpdate';
import { registerVoiceTranscribe } from './voiceTranscribe';
import { isWorkspacePreview, registerWorkspaceBrowser } from './workspaceBrowser';
import { registerWorkspaceEditor } from './workspaceEditor';
import { registerSessionVault } from './sessionVaultIpc';
import { chooseLinuxKeyring } from './sessionVault';

let main: BrowserWindow | null = null;

const isMain = (window: BrowserWindow | null): boolean => Boolean(window && window === main);

function appIcon(): string {
  const file = join(__dirname, '../../resources/icon.png');
  return file.replace(`app.asar${sep}`, `app.asar.unpacked${sep}`);
}

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: 'Kepler',
    icon: appIcon(),
    backgroundColor: '#0b0f1a',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: devToolsAllowed,
    },
  });
  window.once('ready-to-show', () => window.show());
  window.on('closed', () => {
    if (main === window) main = null;
  });
  const dev = devServer();
  void window.loadURL(dev ?? APP_PAGE);
  return window;
}

function showMain(): void {
  if (!main || main.isDestroyed()) main = createWindow();
  if (main.isMinimized()) main.restore();
  main.show();
  main.focus();
}

const debugSwitches = refuseDebugSwitches(app.commandLine);
chooseLinuxKeyring(process.platform, app.commandLine);
if (debugSwitches.length) {
  console.error(`Kepler: refusing to start with ${debugSwitches.map((s) => `--${s}`).join(', ')}; packaged builds don't allow debuggers.`);
  app.exit(1);
}

app.setPath('userData', join(app.getPath('appData'), 'KEPLER'));
app.setName('Kepler');
if (!app.requestSingleInstanceLock()) app.exit(0);

adoptRuntimeCredential();
registerAppScheme();

app.on('second-instance', () => showMain());
app.on('activate', () => showMain());
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

void app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  guardWindows(isWorkspacePreview);
  registerWorkspaceBrowser(isMain);
  registerCommandCenterApi(isMain);
  registerSessionVault(isMain);
  registerVoiceTranscribe(isMain);
  registerWorkspaceEditor(isMain);
  registerVerifiedAppImageUpdate(isMain);
  serveApp(session.defaultSession);
  showMain();
});
