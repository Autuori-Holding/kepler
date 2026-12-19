import { describe, expect, it } from 'vitest';
import { daemonLine, mandateLabel, mandateWhy, modeLabel } from './mandateText';

describe('mandate wording', () => {
  it('names the daemon mode in plain words and never shows a process number', () => {
    expect(modeLabel('embedded_bff')).toBe('inside this app');
    expect(modeLabel('some_new_mode')).toBe('some new mode');
    const line = daemonLine({ enabled: true, mode: 'embedded_bff', ticksCompleted: 12 });
    expect(line).toBe('Running inside this app · 12 checks done');
    expect(line).not.toMatch(/pid|bff|_/i);
  });

  it('counts one check in the singular and says when it is paused', () => {
    expect(daemonLine({ enabled: false, mode: 'standalone', ticksCompleted: 1 })).toBe('Paused as its own service · 1 check done');
  });

  it('gives a reason for every state that is not running', () => {
    expect(mandateWhy({ status: 'active', spentBudgetUsd: 0, maxCycleBudgetUsd: 5 })).toBeNull();
    expect(mandateWhy({ status: 'halted_budget', spentBudgetUsd: 5.5, maxCycleBudgetUsd: 5 })).toBe(
      'Stopped: it spent $5.50 of its $5 budget. Raise the budget to let it continue.',
    );
    expect(mandateWhy({ status: 'paused', spentBudgetUsd: 0, maxCycleBudgetUsd: 5 })).toContain('resume');
    expect(mandateWhy({ status: 'error', spentBudgetUsd: 0, maxCycleBudgetUsd: 5 })).toContain('error');
    expect(mandateWhy({ status: 'weird_state', spentBudgetUsd: 0, maxCycleBudgetUsd: 5 })).toBe('Not running (weird state).');
  });

  it('names a mandate badge by its state and never calls a paused one blocked', () => {
    expect(mandateLabel('paused')).toBe('Paused');
    expect(mandateLabel('halted_budget')).toBe('Budget spent');
    expect(mandateLabel('error')).toBe('Error');
    expect(mandateLabel('active')).toBe('Active');
  });
});
