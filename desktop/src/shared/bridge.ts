import type { WorkspaceEditorBridge } from './workspaceEditor';
import type { WorkspaceBrowserBridge } from './workspaceBrowser';
import type { Accounts } from './accounts';
import type { SetupStep } from './deploySetup';
import type { LanguagePref } from './i18n';

// The contract between the Electron main process and the renderer windows.

/** Appearance: follow macOS, or always light or dark. */
export type Theme = 'system' | 'light' | 'dark';

/**
 * Where this Mac is in the first-run flow: going through it, done with it and showing the getting-started checklist on
 * Tasks, or past both. A Mac set up before the flow existed has none, so it never sees either.
 */
export type Welcome = 'flow' | 'checklist' | 'done';

/** What the first-run flow learns from a deployment before anyone signs in: Kepler is on it, and whether it has an owner. */
export type ServerCheck = { ok: true; url: string; hasOwner: boolean; claimNeedsCode: boolean } | { ok: false; error: string; noKepler?: true };

/**
 * A claim code's sign-in waiting for the owner's yes in the setup terminal (shared/claim.ts), as a window sees it: the
 * check number setup shows beside it, when it times out, and this device's name as setup shows it. The request's secret
 * stays in the main process with the code.
 */
export interface SignInWait {
  check: string;
  until: number;
  device: string;
}

/** How a sign-in went: null once signed in, why not in words to show as they are, or a wait for the owner's yes. */
export type SignInResult = string | null | { wait: SignInWait };

/** What Pair a device hears back: the code and when it expires, why not in words to show, or null when the person said no. */
export type PairingStart = { code: string; expiresAt: number } | { error: string } | null;

export interface KeplerConfig {
  convexUrl: string;
  /** An Electron accelerator, e.g. "Control+Space". */
  shortcut: string;
  launchAtLogin: boolean;
  notifications: boolean;
  /** A notification for each new Slack or Asana item in Inbox. */
  inboxNotifications: boolean;
  /** Epoch ms until which no notification shows; 0 when not paused. */
  pausedUntil: number;
  theme: Theme;
  welcome?: Welcome;
  /** The Language setting as this Mac last read it (Convex prefs hold it), so menus and notifications follow it too. */
  language?: LanguagePref;
}

export interface ConfigState extends KeplerConfig {
  /** Set when the global shortcut couldn't be registered. */
  shortcutError: string | null;
  /** The Kepler account this Mac is signed in to, or null. */
  account: string | null;
  /** A saved sign-in couldn't be read on this launch (the Keychain refused). */
  sessionUnreadable: boolean;
  /** A Windows or Linux computer with no keyring, so sign-ins are unencrypted files only this account can read. */
  secretsInFile: boolean;
  /** The Kepler accounts on this Mac and the active one (shared/accounts.ts). */
  accounts: Accounts;
  /** When this Mac last switched accounts, so the new windows can say so once the account has loaded. */
  switchedAt: number;
  /** A different Kepler is installed under this running one (a rollout replaced the app), so a restart runs it. */
  updateReady: boolean;
}

/** Things the main process asks the main window to show. */
export type NavEvent =
  | { type: 'openSession'; id: string }
  | { type: 'revealTask'; id: string }
  | { type: 'revealOverdue' }
  | { type: 'openInbox'; id: string }
  /** An Agents chat, by its key (a link or a notification): the tab already on it, or a tab of its own. */
  | { type: 'openChat'; chat: string }
  | { type: 'settings'; section?: 'devices' }
  | { type: 'undo' }
  | { type: 'redo' }
  /** An action taken in the quick add or menu bar window, so ⌘Z in the main window can undo it. */
  | { type: 'pushUndo'; entries: unknown[] }
  /** A Markdown file opened from Finder: its document tab. */
  | { type: 'openFile'; path: string }
  /** Edit → Copy as Markdown: the selection in the open document, or all of it. */
  | { type: 'copyMarkdown' };

/** A Markdown file's text and its modified time (ms), or why it couldn't be read. */
export type MarkdownFileRead = { ok: true; text: string; mtime: number } | { ok: false; error: string };
/** A save: the file's new modified time, what another app saved there meanwhile (`conflict`), or why it couldn't be saved. */
export type MarkdownFileWrite = { ok: true; mtime: number } | { ok: false; conflict: true; text: string; mtime: number } | { ok: false; conflict?: undefined; error: string };

/** What came of a right-click on a picture or video, or of opening an attachment of a kind Kepler won't open (`held`). */
export type MediaEvent = { kind: 'saved'; path: string; name: string } | { kind: 'held'; path: string; name: string } | { kind: 'copied'; what: string } | { kind: 'error'; text: string };

/** The main window's widths In flight needs: never narrower than `min`, and grown to `want` (within the screen). */
export interface FlightRoom { min: number; want: number }

/** The computer the app runs on; 'web' is the renderer in a plain browser (pnpm dev:web). */
export type OS = 'mac' | 'windows' | 'linux' | 'web';

export interface KeplerBridge {
  workspaceEditor?: WorkspaceEditorBridge;
  installWorkspaceUpdate?: (version: string) => Promise<{ version: string }>;
  workspaceBrowser?: WorkspaceBrowserBridge;
  requestCommandCenter?(input: {
    path: string;
    method: string;
    authorization: string | null;
    body?: string;
  }): Promise<{ status: number; text: string }>;
  /** Opens the central web login in the system browser and resolves with the session token it hands back. */
  browserSignIn?(): Promise<{ token: string }>;
  /**
   * The streaming half of requestCommandCenter, for /brain/stream: the events arrive on `onEvent` while
   * this promise is still pending, and it settles when the server closes the stream.
   */
  streamCommandCenter?(
    input: {
      id: string;
      path: string;
      method: string;
      authorization: string | null;
      body?: string;
    },
    onEvent: (event: { chunk?: string; done?: boolean; error?: string; status?: number; text?: string }) => void,
  ): Promise<{ status: number }>;
  /** Stops a stream started by streamCommandCenter; the promise settles and the listener is removed. */
  cancelCommandCenterStream?(id: string): void;
  /** Transcribes one WAV segment (base64) locally through voxtype. Desktop only. */
  transcribeVoiceSegment?(wavBase64: string): Promise<string>;
  readonly isMac: boolean;
  readonly os: OS;
  /** A Linux Wayland session, where the quick add shortcut goes through the desktop (Settings explains). */
  readonly wayland: boolean;
  getConfig(): Promise<ConfigState>;
  saveConfig(patch: Partial<KeplerConfig>): Promise<ConfigState>;
  onConfig(cb: (c: ConfigState) => void): () => void;
  onNav(cb: (e: NavEvent) => void): () => void;
  /** Shows the main window, optionally navigating it. */
  openMain(nav?: NavEvent): void;
  /** Opens the global quick add window. */
  openQuickAdd(): void;
  /** Hides the calling window (quick add, menu bar dropdown). */
  hideWindow(): void;
  /** Runs whenever the main process hides this window. */
  onHidden(cb: () => void): () => void;
  /** Fits the calling window's height to its content. */
  resizeWindow(height: number): void;
  /** Keeps the main window wide enough for the In flight panel docked beside the view; null once it closes. */
  fitFlight(room: FlightRoom | null): void;
  /** Hands an action's undo entries to the main window's undo stack. */
  shareUndo(entries: unknown[]): void;
  /** Runs after a picture or video is copied or downloaded from its right-click menu. */
  onMedia(cb: (e: MediaEvent) => void): () => void;
  /** Runs when the Mac wakes from sleep, so a connection that died with it reconnects at once. */
  onWake(cb: () => void): () => void;
  /** Shows a file this app downloaded in Finder. */
  revealFile(path: string): void;
  /** Copies the picture at (x, y), or the video at `url` as a file. */
  copyMedia(url: string, kind: 'image' | 'video', x: number, y: number): void;
  /** Saves a picture or video to Downloads; onMedia hears how it went. */
  downloadMedia(url: string, kind: 'image' | 'video'): void;
  /**
   * PUTs an attachment to the signed upload URL the agent or Capy granted, from the main process where no CORS applies.
   * With an `id`, `onProgress` hears the bytes sent so far and cancelPut(id) stops it (status 0).
   */
  putFile(url: string, type: string, data: ArrayBuffer, id?: string, onProgress?: (sent: number, total: number) => void): Promise<{ ok: boolean; status: number }>;
  cancelPut(id: string): void;
  /** Opens a file in the Mac's own app for its kind, from its bytes or a signed https link; answers null, or why it couldn't. */
  openFile(name: string, from: ArrayBuffer | string): Promise<string | null>;
  /** Saves a chat file to ~/Downloads under its own name (numbered when taken): where it went, or why it couldn't. */
  downloadFile(name: string, from: ArrayBuffer | string): Promise<{ path: string; name: string } | { error: string }>;
  /** The PDF behind an https link, fetched by the main process since the page reaches only its deployment (src/main/csp.ts); null when it isn't one. */
  readPdf(url: string): Promise<ArrayBuffer | null>;
  /** A short-lived access token for this Mac's Kepler account, or null while it isn't signed in. */
  authToken(force: boolean): Promise<string | null>;
  /**
   * Signs in to the deployment at url (or the saved one) with a code: the claim code, which creates its owner account
   * (named `name`, when given) on a deployment with none, or a pairing code from a signed-in device. Saves url only once
   * that worked, so a wrong code stays on screen. Answers null, or why it couldn't, in words to show as they are, or a
   * wait for the owner's yes when the claim code needs it (finishSignIn hears the answer).
   */
  signIn(input: { code: string; url?: string; name?: string }): Promise<SignInResult>;
  /**
   * Waits for the owner's answer to the sign-in signIn or addAccount left waiting, then finishes it as they would have.
   * Answers null once signed in, why not, or '' after cancelSignIn.
   */
  finishSignIn(): Promise<string | null>;
  /** Stops waiting for the owner's answer and takes the request back, so setup stops asking about it. */
  cancelSignIn(): Promise<void>;
  /** Asks the deployment at url whether Kepler is on it and whether it has an owner yet, without saving anything. */
  checkServer(url: string): Promise<ServerCheck>;
  /**
   * Puts Kepler on the Convex deployment at url with a deploy key from its dashboard (or a self-hosted backend's admin key)
   * and signs this computer in as its owner. The key is used for this setup only and never saved. Answers null once
   * signed in, or why not.
   */
  setUpDeployment(input: { url: string; key: string }): Promise<string | null>;
  /** Calls back as each part of setUpDeployment starts. */
  onSetupStep(cb: (step: SetupStep) => void): () => void;
  /** Signs this Mac out of its Kepler account. */
  signOut(): Promise<void>;
  /**
   * Starts pairing a new device on this Mac's account, after the person says yes in a dialog the main process shows.
   * The main process sends the deployment this session's refresh token as proof (convex/pairing.ts), so the window
   * only ever gets the code and when it expires.
   */
  startPairing(): Promise<PairingStart>;
  /** Makes another of this Mac's accounts the active one; every window closes and opens again on it. */
  switchAccount(id: string): Promise<void>;
  /** Adds an account (or signs one in again) and switches to it. Answers null, why it couldn't, or a wait as signIn does. */
  addAccount(input: { url: string; code: string }): Promise<SignInResult>;
  /** Signs this Mac out of one account and forgets everything it stored here. */
  signOutAccount(id: string): Promise<void>;
  /** A Markdown file opened from Finder (only those). */
  readMarkdownFile(path: string): Promise<MarkdownFileRead>;
  /** Saves a Markdown file opened from Finder in one step, unless another app changed it since `base` (its modified time); a `base` of 0 saves anyway. */
  writeMarkdownFile(path: string, text: string, base: number): Promise<MarkdownFileWrite>;
  /** Hears each change another app makes to the file: its new text, or null once it's moved or deleted. Answers the stop function. */
  watchMarkdownFile(path: string, cb: (file: { text: string | null; mtime: number }) => void): () => void;
  /** Shows a Markdown file opened from Finder in Finder. */
  revealMarkdownFile(path: string): void;
  /** Quits and reopens Kepler on the installed build, once `updateReady` says there's a different one. */
  restartToUpdate(): void;
}

export const DEFAULT_SHORTCUT = 'Control+Space';
export const DEFAULT_THEME: Theme = 'system';
