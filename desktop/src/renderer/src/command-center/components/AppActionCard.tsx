import { useState, type ReactElement } from 'react';
import { Check, TriangleAlert } from 'lucide-react';
import type { EngineeringVertical, Project } from '../../../../shared/commandCenter';
import { describeAction, runAction, type AppAction } from '../appActions';

interface AppActionCardProps {
  turnId: string;
  actions: AppAction[];
  projects: Project[];
  verticals: EngineeringVertical[];
  onDone: (projectId: string) => void;
}

const DONE_KEY = 'kepler.actions.done';

const readDone = (): string[] => {
  try {
    return JSON.parse(localStorage.getItem(DONE_KEY) ?? '[]') as string[];
  } catch {
    return [];
  }
};

/** What the Orchestrator wants to change, and the one click that does it. */
export function AppActionCard({ turnId, actions, projects, verticals, onDone }: AppActionCardProps): ReactElement {
  const [done, setDone] = useState(() => readDone().includes(turnId));
  const [busy, setBusy] = useState(false);
  const [finished, setFinished] = useState(0);
  const [error, setError] = useState('');

  async function run(): Promise<void> {
    setBusy(true);
    setError('');
    try {
      let projectId = '';
      // In order: a note may belong to the project created just before it. A retry skips what is done.
      for (let index = finished; index < actions.length; index += 1) {
        projectId = await runAction(actions[index]!, projects, verticals);
        setFinished(index + 1);
      }
      localStorage.setItem(DONE_KEY, JSON.stringify([...readDone(), turnId].slice(-200)));
      setDone(true);
      onDone(projectId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That did not work.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="kp-act" role="group" aria-label="Changes to the app">
      <ul>
        {actions.map((action, index) => (
          <li key={index} data-done={done || index < finished}>
            {done || index < finished ? <Check size={14} aria-label="Done" /> : <span aria-hidden="true">•</span>}
            {describeAction(action)}
          </li>
        ))}
      </ul>
      {error && (
        <p role="alert">
          <TriangleAlert size={14} aria-hidden="true" /> {error}
        </p>
      )}
      <button type="button" className="kp-ws-primary" disabled={busy || done} onClick={() => void run()}>
        {done ? 'Done' : busy ? 'Working…' : error ? 'Try again' : 'Do it'}
      </button>
    </div>
  );
}
