// The working indicator on Mac: v04 bloom-build, drawn live in SVG from Kepler's blossom (shared/agentMark.ts). Each
// petal's grey ghost is drawn under its pink, petal by petal, as in the v04 render; the motion is CSS (PetalLoader.css).
// Not live, it's the ghost alone, in the text colour, for a run that stopped.
import type { ReactElement } from 'react';
import { MARK_PETALS } from '../../shared/agentMark';
import './PetalLoader.css';

export function PetalLoader({ size = 16, live = false, className = '' }: { size?: number; live?: boolean; className?: string }): ReactElement {
  return (
    <svg className={`pl ${live ? 'live' : ''} ${className}`.trim()} width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
      {MARK_PETALS.flatMap(({ i, d }) => [
        <path key={`g${i}`} className="g" d={d} />,
        live ? <path key={`p${i}`} className={`p p${i}`} d={d} /> : null,
      ])}
    </svg>
  );
}
