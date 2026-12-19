import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const canvas = readFileSync(new URL('./ActiveWorkspaceCanvas.tsx', import.meta.url), 'utf8');
const card = readFileSync(new URL('./FirstRunCard.tsx', import.meta.url), 'utf8');

describe('the empty chat', () => {
  it('keeps the composer first: the Brain setup comes after it, not before', () => {
    expect(canvas.indexOf('{composerElement}')).toBeGreaterThan(-1);
    expect(canvas.indexOf('<FirstRunCard')).toBeGreaterThan(canvas.indexOf('{composerElement}'));
  });

  it('shows the three questions only after the owner opens them', () => {
    expect(card).toContain('useState(false)');
    expect(card).toMatch(/if \(!open\)/);
    expect(card.indexOf('if (!open)')).toBeLessThan(card.indexOf('<form'));
  });
});
