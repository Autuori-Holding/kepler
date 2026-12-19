import type { WorkspaceEditorBridge } from './workspaceEditor';
import type { WorkspaceBrowserBridge } from './workspaceBrowser';

/** The contract between the Electron main process and the Command Center renderer. */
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
  /** The desktop session, kept between launches in the system keyring. Absent in the browser. */
  sessionVault?: {
    load(): Promise<string | null>;
    save(token: string): Promise<boolean>;
    clear(): Promise<void>;
  };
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
  cancelCommandCenterStream?(id: string): void;
  transcribeVoiceSegment?(wavBase64: string): Promise<string>;
  readonly isMac: boolean;
  readonly os: 'mac' | 'windows' | 'linux' | 'web';
  readonly wayland: boolean;
}
