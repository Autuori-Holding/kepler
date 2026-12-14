import { Pause, Play, Rocket, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent, type ReactElement } from 'react';
import { ThinkingOrb } from 'thinking-orbs';
import type { Project } from '../../../../shared/commandCenter';
import { ROUTINE_RECIPES, type Routine, type RoutineTrigger } from '../../../../shared/routines';
import { api } from '../apiClient';
import { describeTrigger, sinceLabel } from '../routineText';
import './routines.css';

type Kind = RoutineTrigger['kind'];
type Away = Awaited<ReturnType<typeof api.getAway>>;

const KINDS: ReadonlyArray<{ id: Kind; label: string }> = [
  { id: 'manual', label: 'Only when I press Run' },
  { id: 'every', label: 'Every few minutes' },
  { id: 'daily', label: 'Once a day' },
  { id: 'card_failed', label: 'When a worker fails' },
  { id: 'card_ready', label: 'When work is ready for review' },
];
const SEEN_KEY = 'kepler.away.seen';

export function RoutinesPanel({ projects, focusedProjectId, active }: { projects: Project[]; focusedProjectId?: string; active: boolean }): ReactElement {
  const [routines, setRoutines] = useState<Routine[]>([]);
  const [away, setAway] = useState<Away | null>(null);
  const [since] = useState(() => localStorage.getItem(SEEN_KEY) ?? '');
  const [projectId, setProjectId] = useState(focusedProjectId ?? projects[0]?.id ?? '');
  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [kind, setKind] = useState<Kind>('manual');
  const [minutes, setMinutes] = useState(60);
  const [time, setTime] = useState('08:00');
  const [autoLaunch, setAutoLaunch] = useState(false);
  const [limit, setLimit] = useState(3);
  const [error, setError] = useState<string | null>(null);
  /** Routine id to the moment Run was pressed. */
  const [waiting, setWaiting] = useState<Record<string, number>>({});

  const firstProject = projects[0]?.id;
  useEffect(() => {
    const next = focusedProjectId ?? firstProject;
    if (next) setProjectId(next);
  }, [focusedProjectId, firstProject]);

  const load = useCallback(async (): Promise<void> => {
    const [list, report] = await Promise.all([api.getRoutines(), api.getAway(since)]);
    setRoutines(list.routines);
    setAway(report);
    // A run that started since the click has been recorded: it is no longer waiting.
    setWaiting((pending) =>
      Object.fromEntries(
        Object.entries(pending).filter(
          ([id, pressed]) => !list.routines.find((r) => r.id === id)?.history.some((h) => Date.parse(h.at) >= pressed - 2000),
        ),
      ),
    );
  }, [since]);

  useEffect(() => {
    if (!active) return;
    let stopped = false;
    const refresh = (): void => {
      load().catch((e: unknown) => {
        if (!stopped) setError(e instanceof Error ? e.message : 'Routines could not be read.');
      });
    };
    refresh();
    const timer = setInterval(refresh, 5000);
    localStorage.setItem(SEEN_KEY, new Date().toISOString());
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [active, load]);

  const attempt = (work: Promise<unknown>): void => {
    setError(null);
    work.then(load).catch((e: unknown) => setError(e instanceof Error ? e.message : 'That did not work.'));
  };

  const trigger = (): RoutineTrigger => {
    if (kind === 'every') return { kind, minutes };
    if (kind === 'daily') {
      const [hour = 8, minute = 0] = time.split(':').map(Number);
      return { kind, hour, minute };
    }
    return { kind };
  };

  const create = (event: FormEvent): void => {
    event.preventDefault();
    attempt(
      api.createRoutine({ projectId, name: name.trim(), prompt: prompt.trim(), trigger: trigger(), autoLaunch, maxLaunchesPerDay: limit }).then(() => {
        setName('');
        setPrompt('');
      }),
    );
  };

  const useRecipe = (id: string): void => {
    const recipe = ROUTINE_RECIPES.find((r) => r.id === id);
    if (!recipe) return;
    setName(recipe.name);
    setPrompt(recipe.prompt);
    setKind(recipe.trigger.kind);
    if (recipe.trigger.kind === 'daily') setTime(`${String(recipe.trigger.hour).padStart(2, '0')}:${String(recipe.trigger.minute).padStart(2, '0')}`);
  };

  const shown = routines.filter((r) => !projectId || r.projectId === projectId);
  const projectName = (id: string): string => projects.find((p) => p.id === id)?.name ?? id;

  return (
    <div className="kp-rt">
      {away && away.runs.length + away.cards.length > 0 && (
        <section className="kp-rt-away" aria-label="While you were away">
          <h2>While you were away</h2>
          <ul>
            {away.cards.slice(0, 6).map((card) => (
              <li key={card.key}>
                <b>{card.key}</b> {card.summary} <small>{sinceLabel(card.at)}</small>
              </li>
            ))}
            {away.runs.slice(0, 6).map(({ run, routineName }) => (
              <li key={run.id}>
                <b>{routineName}</b> {run.detail} <small>{sinceLabel(run.at)}</small>
              </li>
            ))}
          </ul>
        </section>
      )}

      {error && <p className="kp-rt-error" role="alert">{error}</p>}

      <section aria-label="Ready routines">
        <h2>Start from a ready routine</h2>
        <div className="kp-rt-recipes">
          {ROUTINE_RECIPES.map((recipe) => (
            <button key={recipe.id} type="button" onClick={() => useRecipe(recipe.id)}>
              <b>{recipe.name}</b>
              <span>{recipe.about}</span>
            </button>
          ))}
        </div>
      </section>

      <form className="kp-rt-form" onSubmit={create} aria-label="New routine">
        <label>
          Project
          <select className="cc-input" value={projectId} onChange={(e) => setProjectId(e.target.value)} required>
            <option value="">Choose a project</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>
        </label>
        <label>
          Name
          <input className="cc-input" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} required />
        </label>
        <label className="kp-rt-wide">
          What should it do
          <textarea className="cc-input" rows={3} value={prompt} onChange={(e) => setPrompt(e.target.value)} maxLength={4000} required />
        </label>
        <label>
          Starts
          <select className="cc-input" value={kind} onChange={(e) => setKind(e.target.value as Kind)}>
            {KINDS.map((k) => (
              <option key={k.id} value={k.id}>{k.label}</option>
            ))}
          </select>
        </label>
        {kind === 'every' && (
          <label>
            Minutes
            <input className="cc-input" type="number" min={15} max={10080} value={minutes} onChange={(e) => setMinutes(Number(e.target.value))} />
          </label>
        )}
        {kind === 'daily' && (
          <label>
            At
            <input className="cc-input" type="time" value={time} onChange={(e) => setTime(e.target.value)} />
          </label>
        )}
        <label className="kp-rt-check">
          <input type="checkbox" checked={autoLaunch} onChange={(e) => setAutoLaunch(e.target.checked)} />
          Launch workers without asking me
        </label>
        {autoLaunch && (
          <label>
            At most per day
            <input className="cc-input" type="number" min={1} max={20} value={limit} onChange={(e) => setLimit(Number(e.target.value))} />
          </label>
        )}
        <button type="submit" className="kp-rt-btn is-primary" disabled={!projectId || !name.trim() || !prompt.trim()}>Create routine</button>
      </form>

      <section aria-label="Your routines">
        <h2>{projectId ? `Routines of ${projectName(projectId)}` : 'All routines'}</h2>
        {shown.length === 0 && <p className="kp-rt-muted">No routine yet. Pick a ready one above, or write your own.</p>}
        <ul className="kp-rt-list">
          {shown.map((routine) => (
            <li key={routine.id} className={routine.paused ? 'is-paused' : ''}>
              <header>
                <div>
                  <b>{routine.name}</b>
                  <small>
                    {projectName(routine.projectId)} · {describeTrigger(routine.trigger)} ·{' '}
                    {routine.autoLaunch ? `launches up to ${routine.maxLaunchesPerDay} a day` : 'waits for you before launching'}
                  </small>
                </div>
                {waiting[routine.id] !== undefined && <ThinkingOrb state="solving" size={20} theme="auto" aria-label="Running" />}
                <button
                  type="button"
                  className="kp-rt-btn"
                  disabled={waiting[routine.id] !== undefined}
                  onClick={() => {
                    setWaiting((pending) => ({ ...pending, [routine.id]: Date.now() }));
                    attempt(api.runRoutine(routine.id));
                  }}
                >
                  <Play size={13} aria-hidden="true" /> Run now
                </button>
                <button type="button" className="kp-rt-btn" onClick={() => attempt(api.updateRoutine(routine.id, { paused: !routine.paused }))}>
                  {routine.paused ? <Play size={13} aria-hidden="true" /> : <Pause size={13} aria-hidden="true" />}
                  {routine.paused ? 'Resume' : 'Pause'}
                </button>
                <button
                  type="button"
                  className="kp-rt-btn"
                  aria-label={`Delete ${routine.name}`}
                  onClick={() => {
                    if (window.confirm(`Delete the routine "${routine.name}"?`)) attempt(api.deleteRoutine(routine.id));
                  }}
                >
                  <Trash2 size={13} aria-hidden="true" />
                </button>
              </header>
              <ol>
                {routine.history.slice(0, 5).map((run) => (
                  <li key={run.id} className={`is-${run.outcome}`}>
                    <span className="kp-rt-outcome">{run.outcome}</span>
                    <p>{run.detail}</p>
                    <small>{run.reason} · {sinceLabel(run.at)}</small>
                    {run.orders && run.orders.length > 0 && (
                      <>
                        <details>
                          <summary>Read the {run.orders.length} order(s)</summary>
                          <pre>{run.orders.join('\n\n')}</pre>
                        </details>
                        <button type="button" className="kp-rt-btn is-primary" onClick={() => attempt(api.launchRoutineRun(routine.id, run.id))}>
                          <Rocket size={13} aria-hidden="true" /> Launch
                        </button>
                      </>
                    )}
                  </li>
                ))}
              </ol>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
