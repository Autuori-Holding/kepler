import { useEffect, useState } from 'react';
import { Play } from 'lucide-react';
import { api } from '../apiClient';

const FINAL = new Set(['done', 'failed', 'cancelled', 'rejected']);
const POLL_MS = 4000;

interface Running {
  runId: string;
  tasks: Array<{ taskId: string; title: string; agent: string; status?: string }>;
}

/** The one action that turns an approved plan into workers, and what they are doing. */
export function PlanRunBar({ orders, goal, projectId }: { orders: string[]; goal: string; projectId?: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [run, setRun] = useState<Running | null>(null);
  const pending = run?.tasks.filter((task) => !FINAL.has(task.status ?? '')).map((task) => task.taskId).join(',') ?? '';

  useEffect(() => {
    if (!pending) return;
    const timer = window.setInterval(() => {
      api
        .planTasks(pending.split(','))
        .then(({ tasks }) =>
          setRun((current) =>
            current && {
              ...current,
              tasks: current.tasks.map((task) => ({ ...task, status: tasks.find((t) => t.taskId === task.taskId)?.status ?? task.status })),
            },
          ),
        )
        .catch((err: unknown) => setError(err instanceof Error ? err.message : 'Stato non disponibile'));
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [pending]);

  async function launch() {
    if (!projectId) return;
    setBusy(true);
    setError('');
    try {
      setRun(await api.runPlan({ projectId, goal, orders }));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Il lancio non è riuscito');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="kp-ag-plan-run" aria-live="polite">
      {!run && (
        <button type="button" className="kp-ag-mini-btn accent kp-touch-btn" onClick={launch} disabled={busy || !projectId}>
          <Play size={12} aria-hidden="true" /> {busy ? 'Avvio in corso…' : 'Lancia gli operai'}
        </button>
      )}
      {!projectId && <p className="kp-ag-artifact-sub">Apri prima una cartella di progetto (Workspace Editor, «Open folder»).</p>}
      {run?.tasks.map((task) => (
        <p key={task.taskId} className="kp-ag-artifact-sub">
          <span className="cc-mono kp-ag-sec-pill">{task.status ?? 'avviato'}</span> {task.title} · {task.agent}
        </p>
      ))}
      {error && <p className="kp-ag-artifact-sub" role="alert">{error}</p>}
    </div>
  );
}
