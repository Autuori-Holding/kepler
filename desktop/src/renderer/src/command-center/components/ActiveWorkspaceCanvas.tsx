import { lazy, Suspense, type ReactElement, type ReactNode } from 'react';
import type { Project } from '../../../../shared/commandCenter';
// Only the first conversation of an empty Brain needs it, so it stays out of the main bundle.
const FirstRunCard = lazy(() => import('./FirstRunCard').then((module) => ({ default: module.FirstRunCard })));
import { KeplerMark } from '../KeplerBrand';

export interface ActiveWorkspaceCanvasProps {
  currentProject: Project | null;
  userName?: string;
  composerElement: ReactNode;
  mcpOptionsElement?: ReactNode;
  /** Recent-project chips between the greeting and the composer. */
  projectsRow?: ReactNode;
}

/** A new conversation: one question in the middle, the composer at the bottom. */
export function ActiveWorkspaceCanvas({ currentProject, userName, composerElement, mcpOptionsElement, projectsRow }: ActiveWorkspaceCanvasProps): ReactElement {
  const name = userName?.trim().split(/\s+/)[0];
  return (
    <div className="kp-chat-empty">
      <div className="kp-chat-hero">
        <KeplerMark size={42} className="kp-chat-hero-mark" />
        <h1>{name ? `Hey ${name}, ` : ''}what should we build today?</h1>
        {projectsRow}
      </div>
      <section className="kp-chat-dock" aria-label="Agent chat composer">
        {composerElement}
        {mcpOptionsElement}
        {currentProject && (
          <Suspense fallback={null}>
            <FirstRunCard projectId={currentProject.id} projectName={currentProject.name} />
          </Suspense>
        )}
      </section>
    </div>
  );
}
