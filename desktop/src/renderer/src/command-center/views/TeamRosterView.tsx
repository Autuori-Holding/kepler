import { useEffect, useState, type ReactElement } from 'react';
import type { EngineeringVertical, Project, TeamView } from '../../../../shared/commandCenter';
import { api } from '../apiClient';
import { AgentFace } from '../components/AgentFace';
import { rosterGroups, type RosterMember } from '../teamRoster';

interface TeamRosterViewProps {
  projects: Project[];
  focusedProjectId?: string;
  verticals: EngineeringVertical[];
  onOpenTeamEditor: () => void;
  onOpenMarket: () => void;
}

/** The team of one project as people to pick from: a list with faces, and who the chosen one is. */
export function TeamRosterView({ projects, focusedProjectId, verticals, onOpenTeamEditor, onOpenMarket }: TeamRosterViewProps): ReactElement {
  const [projectId, setProjectId] = useState(focusedProjectId ?? projects[0]?.id ?? '');
  const [view, setView] = useState<TeamView | null>(null);
  const [error, setError] = useState('');
  const [selectedId, setSelectedId] = useState('');

  useEffect(() => {
    if (focusedProjectId) setProjectId(focusedProjectId);
  }, [focusedProjectId]);

  useEffect(() => {
    if (!projectId) return;
    let current = true;
    setView(null);
    setError('');
    api
      .getProjectTeam(projectId)
      .then((next) => current && setView(next))
      .catch((err: unknown) => current && setError(err instanceof Error ? err.message : 'Could not read the team'));
    return () => {
      current = false;
    };
  }, [projectId]);

  const groups = view ? rosterGroups(view, verticals) : [];
  const members = groups.flatMap((group) => group.members);
  const selected: RosterMember | undefined = members.find((m) => m.id === selectedId) ?? members[0];
  const project = projects.find((p) => p.id === projectId);

  return (
    <div className="kp-roster">
      <aside className="kp-roster-list" aria-label="Team members">
        <div className="kp-roster-list-head">
          <select aria-label="Project" value={projectId} onChange={(event) => setProjectId(event.target.value)}>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>
          <button type="button" className="kp-decision-secondary" onClick={onOpenMarket}>Add agents</button>
        </div>

        {error && <p className="kp-roster-note" role="alert">{error}</p>}
        {!error && !view && <p className="kp-roster-note" role="status">Reading the team…</p>}
        {view && members.length === 0 && (
          <p className="kp-roster-note">{project?.name ?? 'This project'} has no team yet. Add agents from the market.</p>
        )}

        {groups.map((group) => (
          <section key={group.title}>
            <h3>{group.title}</h3>
            {group.members.map((member) => (
              <button
                key={member.id}
                type="button"
                className="kp-roster-row"
                aria-current={member.id === selected?.id ? 'true' : undefined}
                onClick={() => setSelectedId(member.id)}
              >
                <AgentFace id={member.vertical || member.id} name={member.name} size={44} paused={member.id !== selected?.id} />
                <span>
                  <strong>{member.name}</strong>
                  <small>{member.enabled ? member.roleLabel : 'Turned off'}</small>
                </span>
              </button>
            ))}
          </section>
        ))}
      </aside>

      {selected && (
        <article className="kp-roster-detail" aria-label={selected.name}>
          <AgentFace id={selected.vertical || selected.id} name={selected.name} size={88} />
          <h2>{selected.name}</h2>
          <p className="kp-roster-meta">
            {selected.roleLabel} on {project?.name} · runs with {selected.runtime}
            {selected.model ? ` · ${selected.model}` : ''}
          </p>
          {selected.mission && <p className="kp-roster-mission">{selected.mission}</p>}
          <button type="button" className="kp-decision-secondary" onClick={onOpenTeamEditor}>Change the team</button>
        </article>
      )}
    </div>
  );
}
