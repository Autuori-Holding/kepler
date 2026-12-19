// Shown once, on an empty Owner Brain: three questions whose answers the agents will read.
import { useEffect, useState, type FormEvent, type ReactElement } from 'react';
import { api } from '../apiClient';
import { firstRunNotes, type FirstRunAnswers } from '../firstRun';
import './firstRunCard.css';

const DISMISSED = 'kp-first-run-dismissed';
const QUESTIONS: Array<[keyof FirstRunAnswers, string, string]> = [
  ['style', 'How should agents answer you?', 'Short sentences, answer first'],
  ['never', 'What must they ask you about first?', 'Deploys, payments, deleting data'],
  ['purpose', 'What is this project for?', 'An online shop for handmade shoes'],
];

export function FirstRunCard({ projectId, projectName }: { projectId: string; projectName: string }): ReactElement | null {
  const [visible, setVisible] = useState(false);
  // Closed it is one quiet line under the composer; the three questions open on request.
  const [open, setOpen] = useState(false);
  const [answers, setAnswers] = useState<FirstRunAnswers>({ style: '', never: '', purpose: '' });
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    let live = true;
    if (localStorage.getItem(DISMISSED)) return;
    void api
      .getBrainNotes(projectId)
      .then((view) => {
        const empty = view.ownerVisible && !view.unavailable.includes('owner') && !view.notes.some((note) => note.scope === 'owner');
        if (live) setVisible(empty);
      })
      .catch(() => {
        // Without the Brain there is nothing to ask: the card stays hidden.
      });
    return () => {
      live = false;
    };
  }, [projectId]);

  if (!visible) return null;

  const notes = firstRunNotes(answers, projectName);

  if (!open) {
    return (
      <div className="kp-first-run-line">
        <button type="button" className="kp-first-run-open" onClick={() => setOpen(true)}>
          Teach your agents how you work <span aria-hidden="true">·</span> <strong>Set up your Brain</strong>
        </button>
        <button
          type="button"
          className="kp-first-run-dismiss"
          aria-label="Hide the Brain setup"
          onClick={() => {
            localStorage.setItem(DISMISSED, '1');
            setVisible(false);
          }}
        >
          ×
        </button>
      </div>
    );
  }

  async function save(event: FormEvent): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setMessage('');
    try {
      for (const note of notes) {
        const { note: created } = await api.createBrainNote(projectId, note);
        await api.updateBrainNote(projectId, created.id, { status: 'active' });
      }
      localStorage.setItem(DISMISSED, '1');
      setVisible(false);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Could not save the notes');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="kp-first-run" aria-label="Set up your Brain" onSubmit={(event) => void save(event)}>
      <h2>Three answers, and your agents start knowing you</h2>
      <p>They are saved as notes in your Brain. You can change them there at any time.</p>
      {QUESTIONS.map(([key, question, example]) => (
        <label key={key}>
          <span>{question}</span>
          <input value={answers[key]} placeholder={`For example: ${example}`} maxLength={500} onChange={(event) => setAnswers({ ...answers, [key]: event.target.value })} />
        </label>
      ))}
      {message && <p className="kp-first-run-error" role="alert">{message}</p>}
      <footer>
        <button
          type="button"
          className="cc-btn"
          onClick={() => {
            localStorage.setItem(DISMISSED, '1');
            setVisible(false);
          }}
        >
          Not now
        </button>
        <button type="submit" className="kp-gold-cta" disabled={busy || notes.length === 0}>
          {busy ? 'Saving…' : 'Save to Brain'}
        </button>
      </footer>
    </form>
  );
}
