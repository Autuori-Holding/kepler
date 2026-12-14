import { type ReactElement, type ReactNode } from 'react';
import type { Project } from '../../../../shared/commandCenter';
import { FirstRunCard } from './FirstRunCard';

export interface ActiveWorkspaceCanvasProps {
  currentProject: Project | null;
  userName?: string;
  composerElement: ReactNode;
  mcpOptionsElement?: ReactNode;
}

/** A new conversation: one question in the middle, the composer at the bottom. */
export function ActiveWorkspaceCanvas({ currentProject, userName, composerElement, mcpOptionsElement }: ActiveWorkspaceCanvasProps): ReactElement {
  const name = userName?.trim().split(/\s+/)[0];
  return (
    <div className="kp-chat-empty">
      <h1>{name ? `Hey ${name}, ` : ''}what should we build today?</h1>
      <section className="kp-chat-dock" aria-label="Agent chat composer">
        {currentProject && <FirstRunCard projectId={currentProject.id} projectName={currentProject.name} />}
        {composerElement}
        {mcpOptionsElement}
      </section>
    </div>
  );
}
