import { describe, expect, it } from 'vitest';
import { applySeed, applySwitchSeed, DEVICE_KEYS, deviceSeed } from './devicePrefs';

const storage = (init: Record<string, string>) => {
  const m = new Map(Object.entries(init));
  return { m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
};

describe('device prefs across accounts', () => {
  it('carries the look of the app and keeps each account’s own filters, folds and project tab', () => {
    const work = storage({
      'kepler.display': JSON.stringify({ density: 'comfortable', sideW: 280, layout: 'board', filters: { project: ['p-work'] }, folded: { done: true }, pjTab: 'p-work' }),
      'kepler.document-markdown': '1',
      'kepler.split': '{"left":"work-tab"}',
      'kepler.tabs': 'work tabs',
    });
    const home = storage({ 'kepler.display': JSON.stringify({ density: 'compact', filters: { project: ['p-home'] }, pjTab: 'p-home' }), 'kepler.calendarChip': 'hidden', 'kepler.tabs': 'home tabs' });
    applySeed(deviceSeed(work.getItem), home);
    expect(JSON.parse(home.m.get('kepler.display')!)).toEqual({ density: 'comfortable', sideW: 280, layout: 'board', filters: { project: ['p-home'] }, pjTab: 'p-home' });
    expect(home.m.get('kepler.document-markdown')).toBe('1');
    expect(home.m.has('kepler.calendarChip')).toBe(false);
    expect(home.m.get('kepler.tabs')).toBe('home tabs');
    expect(home.m.has('kepler.split')).toBe(false);
  });

  it('leaves a new account’s storage alone when there is nothing to carry, and survives damaged values', () => {
    const fresh = storage({});
    applySeed({}, fresh);
    expect(fresh.m.size).toBe(0);
    applySeed(deviceSeed(storage({ 'kepler.display': 'not json' }).getItem), fresh);
    expect(fresh.m.has('kepler.display')).toBe(false);
  });

  it('seeds once per switch, so a window opened later keeps what changed since', () => {
    const home = storage({});
    const seed = { at: 100, values: deviceSeed(storage({ 'kepler.display': JSON.stringify({ density: 'compact' }) }).getItem) };
    applySwitchSeed(seed, home);
    expect(JSON.parse(home.m.get('kepler.display')!)).toEqual({ density: 'compact' });
    home.setItem('kepler.display', JSON.stringify({ density: 'comfortable' }));
    applySwitchSeed(seed, home);
    expect(JSON.parse(home.m.get('kepler.display')!)).toEqual({ density: 'comfortable' });
    applySwitchSeed({ at: 0, values: {} }, storage({}));
    applySwitchSeed({ ...seed, at: 200 }, home);
    expect(JSON.parse(home.m.get('kepler.display')!)).toEqual({ density: 'compact' });
  });

  // What one account keeps locally never reaches another. Each account's windows have their own
  // storage (main/accounts.ts), and a switch carries over only DEVICE_KEYS, so none of these may be among them.
  it.each([
    ['DraftSync drafts', 'kepler.drafts'],
    ['draft sync bases', 'kepler.draftBases'],
    ['unsent sends', 'kepler.sends.capy:thread-1'],
    ['the profile', 'kepler.profile'],
    ['agent tabs', 'kepler.agentTabs'],
    ['document places', 'kepler.document-places'],
  ])('never carries %s (%s) into another account', (_what, key) => {
    expect(DEVICE_KEYS).not.toContain(key);
    const left = storage({ [key]: 'from the account being left', 'kepler.display': JSON.stringify({ density: 'compact' }) });
    const next = storage({ [key]: 'the next account’s own' });
    applySwitchSeed({ at: 1, values: deviceSeed(left.getItem) }, next);
    expect(next.m.get(key)).toBe('the next account’s own');
    const fresh = storage({});
    applySwitchSeed({ at: 1, values: deviceSeed(left.getItem) }, fresh);
    expect(fresh.m.has(key)).toBe(false);
  });
});
