import type { ReactElement } from 'react';
import type { TeamSwarmAgent, TeamSwarmView } from '../teamSwarm';
import { AgentFace } from './AgentFace';

function agentDetail(agent: TeamSwarmAgent): string {
  const parts: string[] = [];
  if (agent.blocked) parts.push('Blocked');
  else if (agent.waiting) parts.push('Waiting');
  if (agent.doing) parts.push(agent.doing);
  else if (agent.task) parts.push(agent.task);
  if (agent.prNumber > 0) parts.push(`PR #${agent.prNumber}${agent.prDraft ? ' (draft)' : ''}`);
  if (agent.score !== null) parts.push(`${agent.score.toFixed(1)}/10`);
  return parts.join(' · ') || (agent.state === 'finished' ? 'Finished' : 'Idle');
}

/** TeamSwarm's noticeboard: its agents, what it is stuck on, its open tasks and what its agents say to each other. */
export function TeamSwarmSection({ view }: { view: TeamSwarmView }): ReactElement {
  const { counts, gate } = view;
  return (
    <section className="kp-swarm-tool" aria-label="TeamSwarm">
      <header className="kp-swarm-tool-head">
        <h3 className="kp-swarm-subtitle">TeamSwarm{view.project ? <span> · {view.project}</span> : null}</h3>
        {gate && (
          <span className={`kp-swarm-gate is-${gate.state}`} title={gate.lastLine || gate.name}>
            Gate {gate.name ? `${gate.name} ` : ''}
            {gate.state}
          </span>
        )}
      </header>
      <p className="kp-swarm-tool-counts cc-num">
        {counts.working} working · {counts.idle} idle · {counts.blocked} blocked · {counts.tasksOpen} open tasks
      </p>

      {view.alerts.length > 0 && (
        <ul className="kp-swarm-alerts" aria-label="Alerts">
          {view.alerts.map((alert) => (
            <li key={`${alert.level}:${alert.text}`} className={`is-${alert.level}`}>
              {alert.text}
            </li>
          ))}
        </ul>
      )}

      {view.agents.map((agent) => (
        <div key={agent.name} className="kp-swarm-row is-static" title={agentDetail(agent)}>
          <AgentFace id={agent.name} name={agent.name} size={30} status={agent.state === 'working' ? 'running' : undefined} />
          <span className="kp-swarm-row-text">
            <strong>{agent.name}</strong>
            <small>{agentDetail(agent)}</small>
          </span>
          <span className="kp-swarm-since cc-num">{agent.minutes > 0 ? `${agent.minutes}m` : 'now'}</span>
        </div>
      ))}

      {view.tasks.length > 0 && (
        <>
          <div className="kp-ag-section-head">
            <span className="kp-ag-section-label">Open tasks {view.tasks.length}</span>
          </div>
          <ul className="kp-swarm-tasks">
            {view.tasks.map((task) => (
              <li key={`${task.id}:${task.title}`}>
                <span>{task.title}</span>
                <small>{task.state}</small>
              </li>
            ))}
          </ul>
        </>
      )}

      {view.messages.length > 0 && (
        <>
          <div className="kp-ag-section-head">
            <span className="kp-ag-section-label">Board {view.messages.length}</span>
          </div>
          <ul className="kp-swarm-board">
            {view.messages.map((message) => (
              <li key={message.id} className={message.read ? '' : 'is-unread'}>
                <b>
                  {message.from} → {message.to}
                </b>
                {message.needsReply && <em>needs a reply</em>}
                <span>{message.text}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
