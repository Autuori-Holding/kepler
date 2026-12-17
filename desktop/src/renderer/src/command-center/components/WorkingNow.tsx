import type { ReactElement } from 'react';
import type { Project } from '../../../../shared/commandCenter';
import { AGENT_STATES, type AgentRow } from '../agentStatus';
import { projectColor } from '../projectColor';
import { askToOpenSession } from '../useLiveSessions';
import { AgentFace } from './AgentFace';
import { AttentionGlyph } from './AttentionBadge';

interface WorkingNowProps {
  rows: AgentRow[];
  projects: Project[];
  onOpenAgents: () => void;
  onOpenBoard: () => void;
}

// Past this many the rest is on the Board: one long group must not push the others off the screen.
const SHOWN = 4;

/** The sidebar list of the agents at work across every project, grouped by state. */
export function WorkingNow({ rows, projects, onOpenAgents, onOpenBoard }: WorkingNowProps): ReactElement {
  const open = (row: AgentRow): void => {
    if (!row.sessionId) return onOpenBoard();
    askToOpenSession(row.sessionId);
    onOpenAgents();
  };

  return (
    <section className="kp-ag-section kp-working" aria-label="Agents at work">
      {AGENT_STATES.map(({ state, label }) => {
        const group = rows.filter((row) => row.state === state);
        if (group.length === 0) return null;
        return (
          <div key={state}>
            <div className="kp-ag-section-head">
              <span className="kp-ag-section-label">
                <AttentionGlyph state={state} /> {label} {group.length}
              </span>
            </div>
            {group.slice(0, SHOWN).map((row) => (
              <button key={row.key} type="button" className="kp-working-row" onClick={() => open(row)} title={row.detail}>
                <AgentFace id={row.faceId} name={row.name} size={26} status={state === 'working' ? 'running' : undefined} />
                <span>
                  <strong>{row.name}</strong>
                  <small>
                    <b style={{ color: projectColor(projects, row.projectId) }}>{projects.find((p) => p.id === row.projectId)?.name}</b> · {row.detail}
                  </small>
                </span>
              </button>
            ))}
            {group.length > SHOWN && (
              <button type="button" className="kp-ag-see-all" onClick={onOpenBoard}>
                {group.length - SHOWN} more on the Board
              </button>
            )}
          </div>
        );
      })}
      {rows.length === 0 && <div className="kp-ag-ws-empty">No agent is working</div>}
    </section>
  );
}
