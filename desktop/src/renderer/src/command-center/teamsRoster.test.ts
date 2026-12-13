import { describe, expect, it } from 'vitest';
import type { TeamMember } from '../../../shared/commandCenter';
import {
  countByRole,
  filterMembers,
  formatBudgetCents,
  roleLabel,
  roleTone,
  shownFilter,
  sortMembers,
  validateRosterDraft,
} from './teamsRoster';

const member = (role: string, agent_id: string, budget_limit_cents = 0, vertical = ''): TeamMember =>
  ({ agent_id, role, vertical, budget_limit_cents }) as TeamMember;

describe('team roster', () => {
  it('reads coordinators first and unknown roles last', () => {
    const roster = [
      member('monitor', 'm1'),
      member('worker', 'w2'),
      member('coordinator', 'c1'),
      member('prover', 'p1'),
      member('worker', 'w1'),
      member('reviewer', 'r1'),
    ];
    expect(sortMembers(roster).map((m) => m.agent_id)).toEqual(['c1', 'w1', 'w2', 'r1', 'm1', 'p1']);
  });

  it('counts each role and keeps the unknown ones only in the total', () => {
    const counts = countByRole([member('coordinator', 'a'), member('worker', 'b'), member('worker', 'c'), member('prover', 'd')]);
    expect(counts).toEqual({ all: 4, coordinator: 1, worker: 2, reviewer: 0, monitor: 0 });
  });

  it('filters by one role and returns everyone for all', () => {
    const roster = [member('worker', 'a'), member('reviewer', 'b')];
    expect(filterMembers(roster, 'worker').map((m) => m.agent_id)).toEqual(['a']);
    expect(filterMembers(roster, 'all')).toHaveLength(2);
  });

  it('falls back to everyone when the chosen role emptied out', () => {
    const counts = countByRole([member('worker', 'a')]);
    expect(shownFilter('reviewer', counts)).toBe('all');
    expect(shownFilter('worker', counts)).toBe('worker');
  });

  it('writes cents as euros and a missing limit as no ceiling', () => {
    expect(formatBudgetCents(123456)).toBe('€1,234.56');
    expect(formatBudgetCents(0)).toBe('€0.00');
    expect(formatBudgetCents(5)).toBe('€0.05');
    expect(formatBudgetCents(-5)).toBe('-€0.05');
    expect(formatBudgetCents(null)).toBe('No limit');
    expect(formatBudgetCents(Number.NaN)).toBe('No limit');
  });

  it('gives every known role its own tone and reads unknown ones as they came', () => {
    expect([roleTone('coordinator'), roleTone('worker'), roleTone('reviewer'), roleTone('monitor')]).toEqual([
      'purple',
      'info',
      'warning',
      'neutral',
    ]);
    expect(roleTone('prover')).toBe('neutral');
    expect(roleLabel('coordinator')).toBe('Coordinator');
    expect(roleLabel('prover')).toBe('Prover');
    expect(roleLabel('')).toBe('Member');
  });
});


describe('team roster draft validation', () => {
  const valid = (): TeamMember[] => [
    member('coordinator', 'a', 100),
    member('worker', 'b', null as unknown as number),
    member('reviewer', 'c', 0),
  ];

  it('accepts a complete roster with optional unbounded budget', () => {
    expect(validateRosterDraft(valid())).toBeNull();
  });

  it('requires exactly one coordinator and at least one worker', () => {
    expect(validateRosterDraft([member('worker', 'a')])).toContain('exactly one coordinator');
    expect(validateRosterDraft([member('coordinator', 'a')])).toContain('at least one worker');
    expect(validateRosterDraft([member('coordinator', 'a'), member('coordinator', 'b'), member('worker', 'c')]))
      .toContain('exactly one coordinator');
  });

  it('allows at most one reviewer', () => {
    expect(validateRosterDraft([
      member('coordinator', 'a'),
      member('worker', 'b'),
      member('reviewer', 'c'),
      member('reviewer', 'd'),
    ])).toContain('at most one reviewer');
  });

  it('rejects duplicate agent-role pairs but allows one agent in different roles', () => {
    expect(validateRosterDraft([
      member('coordinator', 'a'),
      member('worker', 'b'),
      member('worker', 'b'),
    ])).toContain('same role twice');
    expect(validateRosterDraft([
      member('coordinator', 'a'),
      member('worker', 'a'),
    ])).toBeNull();
  });

  it('rejects negative and fractional budget cents', () => {
    expect(validateRosterDraft([
      member('coordinator', 'a'),
      member('worker', 'b', -1),
    ])).toContain('non-negative integer cents');
    expect(validateRosterDraft([
      member('coordinator', 'a'),
      member('worker', 'b', 1.5),
    ])).toContain('non-negative integer cents');
  });
});
