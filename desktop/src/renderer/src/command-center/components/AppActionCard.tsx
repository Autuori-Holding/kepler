import { useEffect, useRef, useState, type ReactElement } from 'react';
import { Check, TriangleAlert } from 'lucide-react';
import type { EngineeringVertical, Project } from '../../../../shared/commandCenter';
import { describeAction, needsConfirmation, runAction, type AppAction } from '../appActions';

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

/** Changes the Orchestrator was asked for in chat: they run directly. Only human-first automations wait for Confirm. */
export function AppActionCard({ turnId, actions, projects, verticals, onDone }: AppActionCardProps): ReactElement {
  const [done, setDone] = useState(() => readDone().includes(turnId));
  const [busy, setBusy] = useState(false);
  const [finished, setFinished] = useState(0);
  const [error, setError] = useState('');
  const autoRun = useRef(false);

  async function run(throughConfirm: boolean): Promise<void> {
    if (busy || done) return;
    setBusy(true);
    setError('');
    try {
      let projectId = '';
      let index = finished;
      // In order: a note may belong to the project created just before it.
      for (; index < actions.length; index += 1) {
        const action = actions[index]!;
        if (!throughConfirm && needsConfirmation(action)) break;
        projectId = await runAction(action, projects, verticals);
        setFinished(index + 1);
      }
      if (index >= actions.length) {
        localStorage.setItem(DONE_KEY, JSON.stringify([...readDone(), turnId].slice(-200)));
        setDone(true);
        onDone(projectId);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That did not work.');
    } finally {
      setBusy(false);
    }
  }

  const next = actions[finished];
  const waitingForOwner = !!next && needsConfirmation(next);

  useEffect(() => {
    if (done || busy || error || autoRun.current || !next || waitingForOwner) return;
    autoRun.current = true;
    void run(false).finally(() => {
      autoRun.current = false;
    });
  }, [done, busy, error, next, waitingForOwner]); // eslint-disable-line react-hooks/exhaustive-deps

  const showButton = !done && (waitingForOwner || !!error);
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
      {showButton && (
        <button type="button" className="kp-ws-primary" disabled={busy} onClick={() => void run(true)}>
          {busy ? 'Working…' : error ? 'Try again' : 'Confirm'}
        </button>
      )}
      {done && <span className="kp-act-done">Done</span>}
    </div>
  );
}
