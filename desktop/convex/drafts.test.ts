// @vitest-environment edge-runtime
/// <reference types="vite/client" />
// The synced drafts table: edits merge (edit) or the last write wins (put, for older builds), a cleared draft stays
// cleared, old rows go, and nothing but Captain, crew thread and agent chat drafts is ever stored (Slack and DM text never is).
import { convexTest } from 'convex-test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { draftKey } from '../src/shared/agents';
import { captainDraftKey } from '../src/shared/drafts';
import { DRAFT_AGE } from '../src/shared/draftSync';
import { api } from './_generated/api';
import schema from './schema';
import { CANVAS, CANVAS_NAME } from '../src/shared/canvasAgent';

const modules = import.meta.glob('./**/*.ts');
const NOW = Date.parse('2026-11-13T17:00:00Z');
const halcyon = captainDraftKey('jam_halcyon');
const film = draftKey({ _id: 'kx1film', [CANVAS]: { canvasId: 'cv_orbit', chatId: 'ch_film' } as never });

beforeEach(() => vi.useFakeTimers({ now: NOW, toFake: ['Date'] }));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

const row = (conv: string, text: string, updatedAt: number, device = 'mac') => ({ conv, text, updatedAt, device });

describe('drafts:put and drafts:list', () => {
  it(`stores a Captain and an ${CANVAS_NAME} chat draft, and lists them for both devices`, async () => {
    const t = convexTest(schema, modules);
    expect(await t.mutation(api.drafts.put, row(halcyon, 'Ship it', NOW - 10))).toBe(true);
    expect(await t.mutation(api.drafts.put, row(film, 'Cut to 12 s', NOW - 5, 'phone'))).toBe(true);
    expect(await t.query(api.drafts.list, {})).toEqual([
      { conv: halcyon, text: 'Ship it', updatedAt: NOW - 10, device: 'mac' },
      { conv: film, text: 'Cut to 12 s', updatedAt: NOW - 5, device: 'phone' },
    ]);
  });

  it('keeps the later text: an older write is refused', async () => {
    const t = convexTest(schema, modules);
    await t.mutation(api.drafts.put, row(halcyon, 'newer', NOW - 10, 'phone'));
    expect(await t.mutation(api.drafts.put, row(halcyon, 'older', NOW - 20))).toBe(false);
    expect(await t.mutation(api.drafts.put, row(halcyon, 'newest', NOW - 1))).toBe(true);
    expect(await t.query(api.drafts.list, {})).toEqual([{ conv: halcyon, text: 'newest', updatedAt: NOW - 1, device: 'mac' }]);
  });

  it('a cleared or sent draft stays as empty text, so an older copy can’t come back', async () => {
    const t = convexTest(schema, modules);
    await t.mutation(api.drafts.put, row(halcyon, 'Approve #270', NOW - 30));
    await t.mutation(api.drafts.put, row(halcyon, '  ', NOW - 10, 'phone'));
    expect(await t.mutation(api.drafts.put, row(halcyon, 'Approve #270', NOW - 30))).toBe(false);
    expect(await t.query(api.drafts.list, {})).toEqual([{ conv: halcyon, text: '', updatedAt: NOW - 10, device: 'phone' }]);
  });

  it('refuses Slack threads, DMs, Asana tasks, Kepler Agent and edit drafts, and stores nothing', async () => {
    const t = convexTest(schema, modules);
    for (const conv of [draftKey({ _id: 'kx1slackthread' }), draftKey({ _id: 'kx1slackdm' }), 'kepler.agent.new', `~edit:${halcyon}`, 'kepler.draft.capy_jam_halcyon'])
      await expect(t.mutation(api.drafts.put, row(conv, 'private text', NOW))).rejects.toThrow(/Slack and DM drafts stay on the device/);
    expect(await t.run((ctx) => ctx.db.query('drafts').collect())).toEqual([]);
  });

  it('drops rows older than DRAFT_AGE as it writes', async () => {
    const t = convexTest(schema, modules);
    await t.mutation(api.drafts.put, row(halcyon, 'a month ago', NOW - DRAFT_AGE - 1));
    await t.mutation(api.drafts.put, row(film, 'today', NOW));
    expect((await t.query(api.drafts.list, {})).map((d) => d.text)).toEqual(['today']);
  });

  it('needs the owner’s sign-in', async () => {
    vi.stubEnv('KEPLER_DEV_OPEN', '');
    const t = convexTest(schema, modules);
    await expect(t.mutation(api.drafts.put, row(halcyon, 'x', NOW))).rejects.toThrow(/^Sign in to Kepler/);
    await expect(t.query(api.drafts.list, {})).rejects.toThrow(/^Sign in to Kepler/);
  });
});

const edit = (conv: string, base: string, text: string, updatedAt: number, device = 'mac') => ({ conv, base, text, updatedAt, device });

describe('drafts:edit', () => {
  it('stores a first draft, and answers the stored row', async () => {
    const t = convexTest(schema, modules);
    expect(await t.mutation(api.drafts.edit, edit(halcyon, '', 'Ship it', NOW - 10))).toEqual({ conv: halcyon, text: 'Ship it', updatedAt: NOW - 10, device: 'mac' });
    expect(await t.query(api.drafts.list, {})).toEqual([{ conv: halcyon, text: 'Ship it', updatedAt: NOW - 10, device: 'mac' }]);
  });

  it('takes an edit made from the stored text as it is', async () => {
    const t = convexTest(schema, modules);
    await t.mutation(api.drafts.edit, edit(halcyon, '', 'Ship it', NOW - 10));
    expect(await t.mutation(api.drafts.edit, edit(halcyon, 'Ship it', 'Ship it now', NOW - 5, 'phone'))).toMatchObject({ text: 'Ship it now', updatedAt: NOW - 5, device: 'phone' });
  });

  it('merges an edit made from older text with what’s stored, so neither device’s typing is lost', async () => {
    const t = convexTest(schema, modules);
    await t.mutation(api.drafts.edit, edit(halcyon, '', 'Draft typed on A', NOW - 30));
    await t.mutation(api.drafts.edit, edit(halcyon, 'Draft typed on A', 'Draft typed on A and B adds this', NOW - 20, 'phone'));
    const saved = await t.mutation(api.drafts.edit, edit(halcyon, 'Draft typed on A', 'Draft typed on A then more from A', NOW - 25));
    expect(saved).toEqual({ conv: halcyon, text: 'Draft typed on A and B adds this then more from A', updatedAt: NOW - 19, device: 'mac' });
    expect(await t.query(api.drafts.list, {})).toEqual([saved]);
  });

  it('keeps an offline draft and the newer one both when they share nothing', async () => {
    const t = convexTest(schema, modules);
    await t.mutation(api.drafts.edit, edit(halcyon, '', 'ok', NOW - 10, 'phone'));
    expect((await t.mutation(api.drafts.edit, edit(halcyon, '', 'Hold the deploy until the render is checked.', NOW - 60))).text).toBe('ok\n\nHold the deploy until the render is checked.');
  });

  it('an edit that changes nothing stored leaves the row as it was', async () => {
    const t = convexTest(schema, modules);
    await t.mutation(api.drafts.edit, edit(halcyon, '', 'Please ship #301 and #302', NOW - 10, 'phone'));
    expect(await t.mutation(api.drafts.edit, edit(halcyon, 'Ship #301', 'Ship #301 and #302', NOW - 5))).toEqual({ conv: halcyon, text: 'Please ship #301 and #302', updatedAt: NOW - 10, device: 'phone' });
  });

  it('clears a draft sent from the text it was sent from, and stays cleared', async () => {
    const t = convexTest(schema, modules);
    await t.mutation(api.drafts.edit, edit(halcyon, '', 'Approve #270', NOW - 30));
    expect((await t.mutation(api.drafts.edit, edit(halcyon, 'Approve #270', '  ', NOW - 10, 'phone'))).text).toBe('');
    expect((await t.mutation(api.drafts.edit, edit(halcyon, 'Approve #270', 'Approve #270', NOW - 5))).text).toBe('');
  });

  it('works beside put, which builds from before edit still use', async () => {
    const t = convexTest(schema, modules);
    await t.mutation(api.drafts.put, row(halcyon, 'From an old build', NOW - 10, 'phone'));
    expect((await t.mutation(api.drafts.edit, edit(halcyon, '', 'From a new build', NOW - 20))).text).toBe('From an old build\n\nFrom a new build');
    expect(await t.mutation(api.drafts.put, row(halcyon, 'old build again', NOW - 15, 'phone'))).toBe(false);
  });

  it('refuses Slack threads, DMs and other unsynced drafts, and text over the limit', async () => {
    const t = convexTest(schema, modules);
    for (const conv of [draftKey({ _id: 'kx1slackthread' }), draftKey({ _id: 'kx1slackdm' }), 'kepler.agent.new', `~edit:${halcyon}`])
      await expect(t.mutation(api.drafts.edit, edit(conv, '', 'private text', NOW))).rejects.toThrow(/Slack and DM drafts stay on the device/);
    await expect(t.mutation(api.drafts.edit, edit(halcyon, '', 'x'.repeat(20_001), NOW))).rejects.toThrow(/too long/);
    expect(await t.run((ctx) => ctx.db.query('drafts').collect())).toEqual([]);
  });

  it('needs the owner’s sign-in', async () => {
    vi.stubEnv('KEPLER_DEV_OPEN', '');
    const t = convexTest(schema, modules);
    await expect(t.mutation(api.drafts.edit, edit(halcyon, '', 'x', NOW))).rejects.toThrow(/^Sign in to Kepler/);
  });
});
