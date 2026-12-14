import { useEffect, useState, type ReactElement } from 'react';
import { Activity, CheckCircle2, CircleDot, XCircle } from 'lucide-react';
import { runActivityLine, type RunActivityLine } from '../../../../shared/runActivity';
import { streamRunEvents } from '../apiClient';

interface RunActivity {
  lines: RunActivityLine[];
  /** True while the run's stream is open: the last line may still arrive. */
  live: boolean;
}

/**
 * Follows a dispatched run until it finishes. The Orchestrator turn is already over at this point;
 * what streams here is the workers, their evidence and the review.
 */
export function useRunActivity(runId?: string): RunActivity {
  const [lines, setLines] = useState<RunActivityLine[]>([]);
  const [live, setLive] = useState(false);

  useEffect(() => {
    if (!runId) {
      setLines([]);
      setLive(false);
      return;
    }
    setLines([]);
    setLive(true);
    const controller = new AbortController();
    void streamRunEvents(
      runId,
      {
        onEvent: (event) => {
          const line = runActivityLine(event);
          if (line) {
            setLines((prev) => (prev.some((known) => known.key === line.key) ? prev : [...prev, line]));
          }
          if (event.kind === 'run_finished') {
            setLive(false);
            // The control plane keeps the stream open after the last event: close it, and with it
            // the connection this card holds to the desktop bridge.
            controller.abort();
          }
        },
        onEnd: () => setLive(false),
        onError: () => setLive(false),
      },
      controller.signal,
    );
    return () => controller.abort();
  }, [runId]);

  return { lines, live };
}

const TONE_ICON = {
  work: CircleDot,
  ok: CheckCircle2,
  fail: XCircle,
  info: Activity,
} as const;

/** The run's facts under its plan: who started, what the check said, how the review went. */
export function RunActivityPanel({ runId }: { runId?: string }): ReactElement | null {
  const { lines, live } = useRunActivity(runId);
  if (!runId || (lines.length === 0 && !live)) return null;

  return (
    <div className="kp-run-activity" aria-label="Run activity" aria-live="polite">
      <div className="kp-run-activity-head">
        <Activity size={13} aria-hidden="true" />
        <span>Run activity</span>
        {live && <span className="cc-mono kp-ag-badge live">Live</span>}
      </div>
      {lines.length === 0 ? (
        <p className="kp-run-activity-empty">Waiting for the first worker…</p>
      ) : (
        <ul className="kp-run-activity-list">
          {lines.map((line) => {
            const Icon = TONE_ICON[line.tone] ?? Activity;
            return (
              <li key={line.key} data-tone={line.tone} className="kp-run-activity-line">
                <Icon size={13} aria-hidden="true" />
                <span className="kp-run-activity-title">{line.title}</span>
                {line.detail && <span className="kp-run-activity-detail">{line.detail}</span>}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
