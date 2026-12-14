// The last thing read before saving an agent: what it will actually be given.
import type { ReactElement } from 'react';
import { buildMandate, type MandateInput } from '../mandate';
import './mandatePreview.css';

export function MandatePreview({ input }: { input: MandateInput }): ReactElement {
  const mandate = buildMandate(input);
  return (
    <section className="kp-mandate" aria-label="Mandate preview">
      <h3>{mandate.title}</h3>
      <dl>
        {mandate.lines.map((line) => (
          <div key={line.label} className={line.empty ? 'is-empty' : undefined}>
            <dt>{line.label}</dt>
            <dd>{line.value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
