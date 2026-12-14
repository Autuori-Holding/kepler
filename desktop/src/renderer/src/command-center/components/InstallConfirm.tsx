// Read before installing: who publishes it, where it comes from and what it can do.
import { useEffect, useRef, type ReactElement } from 'react';
import type { InstallSummary } from '../installSummary';
import './installConfirm.css';

interface Props {
  summary: InstallSummary;
  onConfirm: () => void;
  onCancel: () => void;
}

export function InstallConfirm({ summary, onConfirm, onCancel }: Props): ReactElement {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
  }, []);

  return (
    <dialog ref={ref} className="kp-install" aria-labelledby="kp-install-title" onClose={onCancel}>
      <h2 id="kp-install-title">
        Install {summary.name}?
      </h2>
      <dl>
        <dt>Type</dt>
        <dd>{summary.kind}</dd>
        <dt>Publisher</dt>
        <dd>{summary.publisher}</dd>
        <dt>Source</dt>
        <dd>{summary.source}</dd>
      </dl>
      <h3>It will be able to</h3>
      <ul>
        {summary.can.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      {!summary.reviewed && <p className="kp-install-warning">Nobody at Kepler has reviewed this listing. Install it only if you trust the publisher.</p>}
      <footer>
        <button type="button" className="cc-btn" autoFocus onClick={() => ref.current?.close()}>
          Cancel
        </button>
        <button type="button" className="kp-gold-cta" onClick={onConfirm}>
          Install
        </button>
      </footer>
    </dialog>
  );
}
