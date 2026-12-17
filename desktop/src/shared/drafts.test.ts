import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentDraftKey, captainDraftKey, copiesToKeep, DRAFT_AGE, DRAFT_LIMIT, Drafts, parseDrafts, UPLOAD_TTL, type DraftDisk, type DraftUpload } from './drafts';
import { draftKey } from './agents';
import { CANVAS, CANVAS_NAME } from './canvasAgent';

const T0 = Date.UTC(2026, 10, 12, 15, 0);
let now = T0;

/** A disk that survives the store, like localStorage or the phone's file. */
function disk(legacy: Record<string, string> = {}): DraftDisk & { raw: string | null; legacyLeft: Record<string, string> } {
  const d = {
    raw: null as string | null,
    legacyLeft: legacy,
    read: () => d.raw,
    write: (raw: string) => void (d.raw = raw),
    legacy: (key: string) => {
      const v = legacy[key];
      if (v === undefined) return null;
      delete legacy[key];
      return v.startsWith('{') ? (JSON.parse(v) as { text: string; picked: [] }) : { text: v, picked: [] };
    },
  };
  return d;
}
const open = (d: DraftDisk) => new Drafts(d, () => now, 0);

const halcyon = captainDraftKey('cap_halcyon'), bramble = captainDraftKey('cap_bramble');
const film = draftKey({ _id: 'i1', [CANVAS]: { canvasId: 'cv_orbit', chatId: 'ch_film' } as never });
const pending = (id: string, bytes = 1000): DraftUpload => ({ id, name: `${id}.png`, type: 'image/png', bytes, progress: 0 });

beforeEach(() => {
  now = T0;
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe('drafts survive switching conversations', () => {
  it('keeps the text and the attachment chip when you open another chat and come back', () => {
    const store = open(disk());
    store.set(halcyon, 'text', 'Use this key art');
    store.set(halcyon, 'ups', (l) => [...l, pending('kepler-a')]);
    expect(store.get(bramble).ups).toEqual([]);
    store.set(bramble, 'text', 'Score it warm');
    const back = store.get(halcyon);
    expect(back.text).toBe('Use this key art');
    expect(back.ups.map((u) => u.name)).toEqual(['kepler-a.png']);
  });

  it('lets an upload finish while you are in another chat', () => {
    const store = open(disk());
    store.set(halcyon, 'ups', [pending('kepler-a')]);
    store.get(bramble);
    store.patchUpload(halcyon, 'kepler-a', { progress: 0.5 });
    store.patchUpload(halcyon, 'kepler-a', { fileId: 'file_1', progress: 1, uploadedAt: now });
    expect(store.get(halcyon).ups[0]).toMatchObject({ fileId: 'file_1', progress: 1 });
  });

  it('tells only that conversation’s composer when its draft changes', () => {
    const store = open(disk());
    const a = vi.fn(), b = vi.fn();
    store.subscribe(halcyon, a);
    store.subscribe(bramble, b);
    store.set(halcyon, 'text', 'hi');
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).not.toHaveBeenCalled();
  });
});

describe('drafts survive a relaunch', () => {
  it('reads back the text, the mentions in it and the uploaded chips, with no upload URL or progress', () => {
    const d = disk(), store = open(d);
    store.set(film, 'text', 'Ping @Lena about this');
    store.set(film, 'picked', [{ id: 'U1', name: 'Lena' }, { id: 'U2', name: 'Theo' }]);
    store.set(film, 'ups', [{ ...pending('kepler-a'), fileId: 'up_1', progress: 1, uploadedAt: now, uri: 'file:///docs/chat-drafts/files/kepler-a.png' }, { ...pending('kepler-b'), progress: 0.4, error: 'offline' }]);
    vi.runAllTimers();
    expect(d.raw).not.toMatch(/putUrl|https?:|blob:|error|offline/);
    now += 60_000;
    const again = open(d).get(film);
    expect(again.text).toBe('Ping @Lena about this');
    expect(again.picked).toEqual([{ id: 'U1', name: 'Lena' }]);
    expect(again.ups).toEqual([
      { id: 'kepler-a', name: 'kepler-a.png', type: 'image/png', bytes: 1000, progress: 1, fileId: 'up_1', uploadedAt: T0, uri: 'file:///docs/chat-drafts/files/kepler-a.png' },
      { id: 'kepler-b', name: 'kepler-b.png', type: 'image/png', bytes: 1000, progress: 0 },
    ]);
  });

  it('keeps Slack and Asana files that upload on send', () => {
    const d = disk(), store = open(d), slack = draftKey({ _id: 'i4' });
    store.set(slack, 'files', [{ id: 'kepler-f', name: 'notes.png', type: 'image/png', bytes: 20 }]);
    store.flush();
    expect(open(d).get(slack).files).toEqual([{ id: 'kepler-f', name: 'notes.png', type: 'image/png', bytes: 20 }]);
  });

  it('carries over the text drafts older builds kept on their own, once', () => {
    const d = disk({ [halcyon]: 'Old captain text', [film]: JSON.stringify({ text: 'Old reply', picked: [] }) });
    const store = open(d);
    expect(store.get(halcyon).text).toBe('Old captain text');
    expect(store.get(film).text).toBe('Old reply');
    expect(d.legacyLeft).toEqual({});
    vi.runAllTimers();
    expect(open(d).get(halcyon).text).toBe('Old captain text');
  });

  it('drops upload ids past their grant, and drafts nobody touched in a month', () => {
    const d = disk(), store = open(d);
    store.set(halcyon, 'ups', [{ ...pending('kepler-a'), fileId: 'up_1', progress: 1, uploadedAt: now }]);
    store.set(halcyon, 'text', 'keep me');
    store.set(bramble, 'text', 'old');
    store.flush();
    now += UPLOAD_TTL + 1;
    expect(open(d).get(halcyon)).toMatchObject({ text: 'keep me', ups: [] });
    now = T0 + DRAFT_AGE + 1;
    expect(parseDrafts(d.raw, now)).toEqual({});
  });
});

describe('drafts clear on send and on remove', () => {
  it('leaves nothing behind once the text and chips are cleared for a send', () => {
    const d = disk(), store = open(d);
    store.set(halcyon, 'text', 'Ship it');
    store.set(halcyon, 'ups', [{ ...pending('kepler-a'), fileId: 'up_1', progress: 1, uploadedAt: now }]);
    store.flush();
    store.set(halcyon, 'text', '');
    store.set(halcyon, 'ups', []);
    store.flush();
    expect(JSON.parse(d.raw!).drafts).toEqual({});
    expect(open(d).get(halcyon).ups).toEqual([]);
  });

  it('forgets a removed chip, and a patch for it after that does nothing', () => {
    const store = open(disk());
    store.set(halcyon, 'ups', [pending('kepler-a'), pending('kepler-b')]);
    store.set(halcyon, 'ups', (l) => l.filter((u) => u.id !== 'kepler-a'));
    store.patchUpload(halcyon, 'kepler-a', { fileId: 'late' });
    expect(store.get(halcyon).ups.map((u) => u.id)).toEqual(['kepler-b']);
    expect(store.hasUpload(halcyon, 'kepler-a')).toBe(false);
  });
});

describe('drafts stay per conversation', () => {
  it(`keys Captains, ${CANVAS_NAME} chats, Slack items and Kepler Agent chats apart`, () => {
    const keys = [captainDraftKey('a'), captainDraftKey('b'), film, draftKey({ _id: 'i4' }), agentDraftKey(null), agentDraftKey('chat1')];
    expect(new Set(keys).size).toBe(keys.length);
    const store = open(disk());
    keys.forEach((k, i) => store.set(k, 'text', String(i)));
    expect(keys.map((k) => store.get(k).text)).toEqual(keys.map((_, i) => String(i)));
  });

  it('never writes an edit box’s draft (keys starting with ~)', () => {
    const d = disk(), store = open(d);
    store.set(`~edit:${film}`, 'text', 'fixing a typo');
    store.flush();
    expect(d.raw).not.toContain('fixing a typo');
  });
});

describe('a store that changed nothing', () => {
  it('writes nothing on flush, so a second Mac window never overwrites the main one’s drafts', () => {
    const d = disk(), main = open(d);
    const tray = open(d);
    main.set(halcyon, 'text', 'typed in the main window');
    main.flush();
    tray.flush();
    expect(open(d).get(halcyon).text).toBe('typed in the main window');
  });
});

describe('draft storage stays bounded', () => {
  it('keeps the newest DRAFT_LIMIT conversations', () => {
    const d = disk(), store = open(d);
    for (let i = 0; i < DRAFT_LIMIT + 5; i++) {
      now += 1000;
      store.set(captainDraftKey(String(i)), 'text', String(i));
    }
    store.flush();
    const kept = Object.keys(parseDrafts(d.raw, now));
    expect(kept).toHaveLength(DRAFT_LIMIT);
    expect(kept).not.toContain(captainDraftKey('0'));
    expect(kept).toContain(captainDraftKey(String(DRAFT_LIMIT + 4)));
  });

  it('keeps local copies of the newest drafts’ files within the byte budget', () => {
    const store = open(disk());
    store.set(halcyon, 'ups', [pending('old-big', 600)]);
    now += 1000;
    store.set(bramble, 'ups', [pending('new-a', 300), pending('new-b', 300)]);
    expect([...copiesToKeep(store.snapshot(), 1000)].sort()).toEqual(['new-a', 'new-b']);
    expect([...copiesToKeep(store.snapshot(), 2000)].sort()).toEqual(['new-a', 'new-b', 'old-big']);
  });
});

describe('drafts belong to one account', () => {
  it('writes what is waiting to the account it was typed in, then shows only the next account’s drafts', () => {
    const work = disk(), home = disk();
    const store = open(work);
    const key = captainDraftKey('jam_halcyon');
    store.set(key, 'text', 'Ship the hero cut');
    const heard = vi.fn();
    store.watch(heard);
    store.reopen(home);
    expect(work.raw).toContain('Ship the hero cut');
    expect(store.get(key).text).toBe('');
    expect(store.snapshot()).toEqual({});
    expect(heard).toHaveBeenCalled();
    store.set(key, 'text', 'Pick up the dry cleaning');
    store.flush();
    expect(home.raw).toContain('Pick up the dry cleaning');
    expect(work.raw).not.toContain('dry cleaning');
    store.reopen(work);
    expect(store.get(key).text).toBe('Ship the hero cut');
  });
});

