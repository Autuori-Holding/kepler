import type { ReactElement } from 'react';
import type { EngineeringVertical, Project, Task } from '../../../../shared/commandCenter';
import { sessionLabel } from '../liveSessions';
import { askToOpenSession, useLiveSessions } from '../useLiveSessions';
import { AgentFace } from './AgentFace';

interface WorkingNowProps {
  projects: Project[];
  tasks: Task[];
  verticals: EngineeringVertical[];
  onOpenAgents: () => void;
  onOpenBoard: () => void;
}

/** The sidebar list of who is at work right now, across every project. */
export function WorkingNow({ projects, tasks, verticals, onOpenAgents, onOpenBoard }: WorkingNowProps): ReactElement {
  const project = (id?: string): string => projects.find((p) => p.id === id)?.name ?? '';
  // Work always belongs to a project: a terminal nobody assigned to one is not listed.
  const sessions = useLiveSessions().filter((s) => project(s.projectId));
  const name = (verticalId: string | undefined, fallback: string): string => verticals.find((v) => v.id === verticalId)?.name ?? fallback;
  const running = tasks.filter((t) => t.status === 'in_progress' && project(t.projectId));

  return (
    <section className="kp-ag-section kp-working" aria-label="Working now">
      <div className="kp-ag-section-head">
        <span className="kp-ag-section-label">Working now</span>
      </div>

      {sessions.map((s) => (
        <button
          key={s.id}
          type="button"
          className="kp-working-row"
          onClick={() => {
            askToOpenSession(s.id);
            onOpenAgents();
          }}
        >
          <AgentFace id={s.verticalId || s.id} name={name(s.verticalId, s.title)} size={26} status={s.state === 'running' ? 'running' : undefined} />
          <span>
            <strong>{name(s.verticalId, s.title)}</strong>
            <small data-state={s.state}>{[project(s.projectId), sessionLabel(s.state)].filter(Boolean).join(' · ')}</small>
          </span>
        </button>
      ))}

      {running.map((t) => {
        const who = name(t.verticalId, t.workerName ?? t.title);
        return (
          <button key={t.id} type="button" className="kp-working-row" onClick={onOpenBoard} title={t.title}>
            <AgentFace id={t.verticalId || t.id} name={who} size={26} status="running" />
            <span>
              <strong>{who}</strong>
              <small data-state="running">{[project(t.projectId), who === t.title ? t.key : t.title].filter(Boolean).join(' · ')}</small>
            </span>
          </button>
        );
      })}

      {sessions.length === 0 && running.length === 0 && <div className="kp-ag-ws-empty">Nobody is working</div>}
    </section>
  );
}
