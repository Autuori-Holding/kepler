import { describe, expect, it } from 'vitest';
import { sinceLabel } from './SwarmPanel';

describe('sinceLabel', () => {
  const now = Date.parse('2026-12-19T10:00:00Z');
  const ago = (ms: number): string => new Date(now - ms).toISOString();

  it('says now for the last minute', () => {
    expect(sinceLabel(ago(20_000), now)).toBe('now');
  });

  it('counts minutes, hours and days', () => {
    expect(sinceLabel(ago(4 * 60_000), now)).toBe('4m');
    expect(sinceLabel(ago(3 * 3_600_000), now)).toBe('3h');
    expect(sinceLabel(ago(2 * 86_400_000), now)).toBe('2d');
  });

  it('never goes negative or breaks on a bad date', () => {
    expect(sinceLabel(ago(-5 * 60_000), now)).toBe('now');
    expect(sinceLabel('not a date', now)).toBe('now');
  });
});
