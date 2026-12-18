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
