// The marks of the agents and model companies Kepler shows. Settings › Agents, first run and the agent chat faces draw
// Capy and the canvas agent; the model picker and a plain chat's face draw the company behind its model (src/shared/modelMarks.ts). The logos are
// their owners' marks from src/shared/brands (brands.ts), so every build, the open-source one included, shows them.
import type { ReactElement } from 'react';
import agentGlyph from './assets/agent-glyph.svg';
import { brandLogo, type Brand } from './brands';
import { agentLogo } from './overlay';
import './ProviderMark.css';
import { CANVAS } from '../../shared/canvasAgent';
import { MODEL_MARKS, type MarkOf } from '../../shared/modelMarks';

export { MODEL_MARKS };

export type MarkProvider = 'capy' | typeof CANVAS | 'anthropic' | 'openai';

/** How a brand's mark is drawn (src/shared/modelMarks.ts MarkOf). */
export type Mark = MarkOf<Brand>;

const MARKS: Record<Exclude<MarkProvider, typeof CANVAS>, Mark> = { capy: { light: 'capy-light', dark: 'capy-dark' }, anthropic: { mono: 'anthropic' }, openai: { mono: 'openai' } };

/** A brand's mark in a `size` square. */
export function BrandMark({ mark, size }: { mark: Mark; size: number }): ReactElement {
  const box = { width: size, height: size, ...(mark.scale ? { transform: `scale(${mark.scale})` } : {}) };
  if ('light' in mark)
    return (
      <span className="pmark-pair" aria-hidden="true" style={box}>
        <img className="lt" src={brandLogo(mark.light)} alt="" />
        <img className="dk" src={brandLogo(mark.dark)} alt="" />
      </span>
    );
  if ('color' in mark)
    return (
      <span className="pmark-color" aria-hidden="true" style={box}>
        <img src={brandLogo(mark.color)} alt="" />
      </span>
    );
  const mask = `url("${brandLogo(mark.mono)}") center / contain no-repeat`;
  return <i aria-hidden="true" style={{ display: 'inline-block', flex: 'none', ...box, background: 'currentColor', mask, WebkitMask: mask }} />;
}

/** A provider's mark in a `size` square. The agent’s keeps its colours. */
export function ProviderMark({ provider, size = 16 }: { provider: MarkProvider; size?: number }): ReactElement {
  if (provider === CANVAS) return <img src={agentLogo ?? agentGlyph} width={size} height={size} alt="" style={{ borderRadius: size * 0.25 }} />;
  return <BrandMark mark={MARKS[provider]} size={size} />;
}

/** The mark of the company behind a model, by its id prefix (providerOf), else the company's initial on a small tile. */
export function ModelProviderMark({ provider, size = 14 }: { provider: string; size?: number }): ReactElement {
  const mark = MODEL_MARKS[provider];
  if (mark) return <BrandMark mark={mark} size={size} />;
  return (
    <span className="pmark-letter" aria-hidden="true" style={{ width: size, height: size, fontSize: size * 0.68, borderRadius: size * 0.28 }}>
      {provider.charAt(0).toUpperCase()}
    </span>
  );
}
