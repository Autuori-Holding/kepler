// @vitest-environment edge-runtime
/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, internal } from './_generated/api';
import schema from './schema';

const modules = import.meta.glob('./**/*.ts');
const PHOTO = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';

afterEach(() => {
  vi.unstubAllEnvs();
});

function deployment() {
  return convexTest(schema, modules);
}

describe('profile prefs', () => {
  it('are shared settings a device fills in once and then follows', async () => {
    const t = deployment();
    await t.mutation(api.prefs.set, { name: 'profileName', value: 'Ada Lovelace', ifUnset: true });
    await t.mutation(api.prefs.set, { name: 'profileName', value: '', ifUnset: true });
    await t.mutation(api.prefs.set, { name: 'profileTitle', value: 'Analytical Engines' });
    await t.mutation(api.prefs.set, { name: 'profilePhoto', value: PHOTO });
    expect(await t.query(api.prefs.get, {})).toEqual({ profileName: 'Ada Lovelace', profileTitle: 'Analytical Engines', profilePhoto: PHOTO });
    await t.mutation(api.prefs.set, { name: 'profilePhoto', value: '' });
    expect((await t.query(api.prefs.get, {})).profilePhoto).toBe('');
  });

  it('refuse a name that is too long and a photo that is not a small image data URL', async () => {
    const t = deployment();
    await expect(t.mutation(api.prefs.set, { name: 'profileName', value: 'x'.repeat(61) })).rejects.toThrow(/Unknown setting/);
    await expect(t.mutation(api.prefs.set, { name: 'profilePhoto', value: 'https://example.com/me.png' })).rejects.toThrow(/Unknown setting/);
    await expect(t.mutation(api.prefs.set, { name: 'profilePhoto', value: 'data:image/svg+xml;base64,PHN2Zz4=' })).rejects.toThrow(/Unknown setting/);
    await expect(t.mutation(api.prefs.set, { name: 'profilePhoto', value: 'data:image/png;base64,' + 'A'.repeat(200_000) })).rejects.toThrow(/Unknown setting/);
    expect(await t.query(api.prefs.get, {})).toEqual({});
  });

  it('still need the owner', async () => {
    const t = deployment();
    vi.stubEnv('KEPLER_DEV_OPEN', '');
    await expect(t.mutation(api.prefs.set, { name: 'profileName', value: 'Mallory' })).rejects.toThrow(/^Sign in to Kepler/);
  });

  it('can be set from the CLI for a rollout, overwriting what a device filled in', async () => {
    const t = deployment();
    await t.mutation(api.prefs.set, { name: 'profileName', value: '', ifUnset: true });
    await t.mutation(internal.prefs.setProfile, { name: 'Ada Lovelace', title: 'Analytical Engines' });
    expect(await t.query(api.prefs.get, {})).toEqual({ profileName: 'Ada Lovelace', profileTitle: 'Analytical Engines' });
    await t.mutation(internal.prefs.setProfile, { photo: PHOTO });
    expect(await t.query(api.prefs.get, {})).toEqual({ profileName: 'Ada Lovelace', profileTitle: 'Analytical Engines', profilePhoto: PHOTO });
    await expect(t.mutation(internal.prefs.setProfile, { photo: 'not a photo' })).rejects.toThrow(/Invalid photo/);
  });

  it('give Kepler Agent the name it reads', async () => {
    const t = deployment();
    expect((await t.query(internal.agent.world, { today: '2026-11-15' })).me).toBe('');
    await t.mutation(internal.prefs.setProfile, { name: 'Ada Lovelace' });
    expect((await t.query(internal.agent.world, { today: '2026-11-15' })).me).toBe('Ada Lovelace');
  });
});
