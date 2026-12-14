import { describe, expect, it } from 'vitest';
import { buildMandate, type MandateInput } from './mandate';

const base: MandateInput = {
  name: ' ',
  model: '',
  tools: [],
  skills: [],
  mcps: [],
  plugins: [],
  maxRuns: 1,
  maxCostUsd: 10,
  instructions: '',
};

const line = (input: MandateInput, label: string) => buildMandate(input).lines.find((item) => item.label === label);

describe('buildMandate', () => {
  it('shows what is still missing', () => {
    expect(buildMandate(base).title).toBe('New agent');
    expect(line(base, 'Job')).toEqual({ label: 'Job', value: 'No vertical chosen', empty: true });
    expect(line(base, 'Skills')?.empty).toBe(true);
    expect(line(base, 'Model')?.value).toBe('auto');
    expect(line(base, 'Limits')?.value).toBe('$10 per run, 1 run at once');
  });

  it('reads the chosen values', () => {
    const full: MandateInput = {
      ...base,
      name: 'Rita',
      project: 'Shop',
      vertical: { name: 'QA', mission: 'Break it before users do.' },
      skills: ['Testing', ' '],
      maxRuns: 3,
      instructions: `Check the\n  empty cart. ${'x'.repeat(200)}`,
    };
    expect(buildMandate(full).title).toBe('Rita, QA');
    expect(line(full, 'Project')?.value).toBe('Shop');
    expect(line(full, 'Skills')?.value).toBe('Testing');
    expect(line(full, 'Limits')?.value).toBe('$10 per run, 3 runs at once');
    expect(line(full, 'Own instructions')?.value.startsWith('Check the empty cart.')).toBe(true);
    expect(line(full, 'Own instructions')?.value.endsWith('…')).toBe(true);
  });
});
