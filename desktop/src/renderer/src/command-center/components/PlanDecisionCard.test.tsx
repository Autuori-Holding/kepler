import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { withInlineCode } from './PlanDecisionCard';

describe('the goal of a plan', () => {
  it('shows code as code, with no backticks left over', () => {
    const out = renderToStaticMarkup(<p>{withInlineCode('`divide(a, b)` raises `ValueError` when `b` is zero.')}</p>);
    expect(out).toBe('<p><code>divide(a, b)</code> raises <code>ValueError</code> when <code>b</code> is zero.</p>');
  });

  it('leaves a sentence without code alone, and a lone backtick too', () => {
    expect(renderToStaticMarkup(<p>{withInlineCode('Plain words.')}</p>)).toBe('<p>Plain words.</p>');
    expect(renderToStaticMarkup(<p>{withInlineCode('a ` b')}</p>)).toBe('<p>a ` b</p>');
  });
});
