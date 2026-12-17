import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { draftKey } from './agents';
import { captainDraftKey, agentDraftKey, Drafts, EMPTY_DRAFT, serializeDrafts, type DraftDisk, type DraftUpload } from './drafts';
import { DRAFT_DEBOUNCE, DRAFT_IDLE, DraftSync, syncedDraft, type DraftEdit, type DraftRow } from './draftSync';
import { mergeText } from './textMerge';
import { CANVAS, CANVAS_NAME } from './canvasAgent';

const T0 = Date.UTC(2026, 10, 13, 17, 0);
const disk = (raw: string | null = null): DraftDisk & { raw: string | null } => {
  const d = { raw, read: () => d.raw, write: (next: string) => void (d.raw = next) };
  return d;
};

/**
 * The Convex drafts table as drafts:edit and drafts:list behave, delivered to every watching device a tick later.
 * `online(false)` holds every write and delivery until it's back, as the Convex client does while disconnected.
 */
function convex() {
  const rows = new Map<string, DraftRow>();
  const devices = new Set<DraftSync>();
  const puts: DraftEdit[] = [];
  const cut = new Set<DraftSync>();
  const waiting = new Map<DraftSync, (() => void)[]>();
  const deliver = () => {
    for (const d of devices) if (!cut.has(d)) d.receive([...rows.values()]);
  };
  const edit = async (e: DraftEdit): Promise<DraftRow> => {
    if (!syncedDraft(e.conv)) throw new Error('refused');
    puts.push(e);
    const cur = rows.get(e.conv);
    const text = !cur || cur.text === e.base ? e.text : mergeText(e.base, e.text, cur.text);
    if (cur && text === cur.text) return cur;
    const row = { conv: e.conv, text, updatedAt: cur ? Math.max(e.updatedAt, cur.updatedAt + 1) : e.updatedAt, device: e.device };
    rows.set(e.conv, row);
    void Promise.resolve().then(deliver);
    return row;
  };
  const join = (sync: DraftSync) => {
    devices.add(sync);
    sync.connect((e) => (cut.has(sync) ? new Promise((resolve) => waiting.set(sync, [...(waiting.get(sync) ?? []), () => void edit(e).then(resolve)])) : edit(e)));
    sync.receive([...rows.values()]);
  };
  /** Takes one device off the network, or brings it back: what it wrote meanwhile lands, then it reads the table. */
  const online = (sync: DraftSync, on: boolean) => {
    if (!on) return void cut.add(sync);
    cut.delete(sync);
    for (const w of waiting.get(sync) ?? []) w();
    waiting.delete(sync);
    void Promise.resolve().then(deliver);
  };
  /** The app is killed: nothing it hadn't written yet ever lands, and it reads nothing more. */
  const kill = (sync: DraftSync) => {
    devices.delete(sync);
    cut.add(sync);
  };
  return { rows, puts, join, deliver, online, kill };
}

/**
 * One app: its drafts store, with `kept` already on disk from before syncing (text and when it was last changed), and
 * its sync. Pass another device's `disks` to relaunch that app from what it left on disk.
 */
function device(name: string, kept: Record<string, [string, number]> = {}, disks = { drafts: disk(serializeDrafts(Object.fromEntries(Object.entries(kept).map(([k, [text, at]]) => [k, { ...EMPTY_DRAFT, text, at }])))), bases: disk() }) {
  const store = new Drafts(disks.drafts, Date.now, 0);
  return { store, sync: new DraftSync(store, name, disks.bases), disks };
}

const halcyon = captainDraftKey('jam_halcyon');
const crew = captainDraftKey('jam_crew_thread-7');
const film = draftKey({ _id: 'kx1film', [CANVAS]: { canvasId: 'cv_orbit', chatId: 'ch_film' } as never });
const slackThread = draftKey({ _id: 'kx1slackthread0001' });
const slackDm = draftKey({ _id: 'kx1slackdm00000002' });
const pending = (id: string): DraftUpload => ({ id, name: `${id}.png`, type: 'image/png', bytes: 1000, progress: 0 });
/** Types text one character at a time, `gap` ms apart, like a person; with `from`, after what's already in the box. */
async function type(store: Drafts, key: string, text: string, gap = 80, from = 0): Promise<void> {
  for (let i = from + 1; i <= text.length; i++) {
    store.set(key, 'text', text.slice(0, i));
    await vi.advanceTimersByTimeAsync(gap);
  }
}

beforeEach(() => vi.useFakeTimers({ now: T0 }));
afterEach(() => vi.useRealTimers());

describe('which drafts sync', () => {
  it(`syncs Captains, crew threads and ${CANVAS_NAME} chats only`, () => {
    expect([halcyon, crew, film].map(syncedDraft)).toEqual([true, true, true]);
    expect(film).toBe(`kepler.draft.${CANVAS}_cv_orbit_ch_film`);
  });

  it('never syncs a Slack thread, a DM, an Asana task, Kepler Agent or an edit box', () => {
    for (const key of [slackThread, slackDm, draftKey({ _id: 'kx1asana' }), agentDraftKey(null), agentDraftKey('chat1'), `~edit:${halcyon}`, 'kepler.draft.capy_jam_x', `kepler.draft.${CANVAS}`])
      expect(syncedDraft(key)).toBe(false);
  });

  it('never sends Slack or DM text to Convex, typed, cleared or kept from before', async () => {
    const db = convex(), mac = device('mac', { [slackDm]: ['kept from last week', T0 - 60_000], [slackThread]: ['and this', T0 - 60_000] });
    db.join(mac.sync);
    await type(mac.store, slackThread, 'see you at 3');
    await type(mac.store, slackDm, ' and the address');
    mac.store.clear(slackThread);
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE * 2);
    expect(db.puts).toEqual([]);
  });

  it('ignores a Slack or DM row even if one ever came back from Convex', async () => {
    const mac = device('mac');
    mac.sync.connect(async (e) => e);
    mac.sync.receive([{ conv: slackDm, text: 'from nowhere', updatedAt: T0 + 1, device: 'phone' }]);
    expect(mac.store.get(slackDm).text).toBe('');
  });
});

describe('writes', () => {
  it('writes once, DRAFT_DEBOUNCE after typing stops', async () => {
    const db = convex(), mac = device('mac');
    db.join(mac.sync);
    await type(mac.store, halcyon, 'Ship the hero cut', 100);
    expect(db.puts).toEqual([]);
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE - 100 - 1);
    expect(db.puts).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(db.puts).toEqual([{ conv: halcyon, text: 'Ship the hero cut', base: '', updatedAt: mac.store.get(halcyon).textAt, device: 'mac' }]);
  });

  it('writes again after the next pause, not per keystroke', async () => {
    const db = convex(), mac = device('mac');
    db.join(mac.sync);
    await type(mac.store, halcyon, 'One');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE);
    await type(mac.store, halcyon, 'One two');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE);
    expect(db.puts.map((p) => p.text)).toEqual(['One', 'One two']);
  });

  it('syncs text only: attachments stay on the device and changing them writes nothing', async () => {
    const db = convex(), mac = device('mac'), phone = device('phone');
    db.join(mac.sync);
    db.join(phone.sync);
    mac.store.set(film, 'ups', [pending('kepler-a')]);
    await type(mac.store, film, 'Use this frame');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE);
    mac.store.set(film, 'ups', []);
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE);
    expect(db.puts).toHaveLength(1);
    expect(Object.keys(db.puts[0]!).sort()).toEqual(['base', 'conv', 'device', 'text', 'updatedAt']);
    expect(phone.store.get(film)).toMatchObject({ text: 'Use this frame', ups: [], files: [] });
  });

  it('a write the server refuses is tried again on the next change to the table, and the text stays', async () => {
    const mac = device('mac');
    const tries: string[] = [];
    let refuse = true;
    mac.sync.connect(async (e) => {
      tries.push(e.text);
      if (refuse) throw new Error('offline');
      return { conv: e.conv, text: e.text, updatedAt: e.updatedAt, device: e.device };
    });
    mac.sync.receive([]);
    await type(mac.store, halcyon, 'Keep me');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE);
    refuse = false;
    mac.sync.receive([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(tries).toEqual(['Keep me', 'Keep me']);
    expect(mac.store.get(halcyon).text).toBe('Keep me');
  });

  it('writes what was typed while disconnected once it connects and reads the table', async () => {
    const db = convex(), mac = device('mac');
    await type(mac.store, halcyon, 'Offline note');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE);
    expect(db.puts).toEqual([]);
    db.join(mac.sync);
    expect(db.rows.get(halcyon)?.text).toBe('Offline note');
  });
});

describe('Mac and phone', () => {
  it('a draft typed on the Mac shows in the phone composer, and back', async () => {
    const db = convex(), mac = device('mac'), phone = device('phone');
    db.join(mac.sync);
    db.join(phone.sync);
    await type(mac.store, halcyon, 'Draft from the Mac');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE);
    expect(phone.store.get(halcyon).text).toBe('Draft from the Mac');
    await type(phone.store, halcyon, 'Draft from the Mac, finished on the phone', 80, 'Draft from the Mac'.length);
    expect(mac.store.get(halcyon).text).toBe('Draft from the Mac');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE);
    expect(mac.store.get(halcyon).text).toBe('Draft from the Mac, finished on the phone');
    expect(db.puts.map((p) => p.device)).toEqual(['mac', 'phone']);
  });

  it('clearing the box or sending clears it on the other device at once, and keeps that device’s attachments', async () => {
    const db = convex(), mac = device('mac'), phone = device('phone');
    db.join(mac.sync);
    db.join(phone.sync);
    await type(mac.store, film, 'Cut it to 12 seconds');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE);
    phone.store.set(film, 'ups', [pending('kepler-phone')]);
    expect(phone.store.get(film).text).toBe('Cut it to 12 seconds');
    mac.store.set(film, 'text', '');
    await vi.advanceTimersByTimeAsync(0);
    expect(db.rows.get(film)?.text).toBe('');
    expect(phone.store.get(film)).toMatchObject({ text: '', ups: [{ id: 'kepler-phone' }] });
  });

  it('clears a sent draft from the other device and it stays cleared', async () => {
    const db = convex(), mac = device('mac'), phone = device('phone');
    db.join(mac.sync);
    db.join(phone.sync);
    await type(phone.store, halcyon, 'Approve #270');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE);
    expect(mac.store.get(halcyon).text).toBe('Approve #270');
    phone.store.set(halcyon, 'text', '');
    phone.store.set(halcyon, 'ups', []);
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE);
    expect(mac.store.get(halcyon).text).toBe('');
    expect(mac.store.snapshot()[halcyon]).toBeUndefined();
    db.deliver();
    expect(mac.store.get(halcyon).text).toBe('');
  });
});

/** Types into two devices' boxes at once, a character on each every `gap` ms, each after what its box already holds. */
async function both(one: Drafts, two: Drafts, key: string, a: string, b: string, gap = 60): Promise<void> {
  const from = [one.get(key).text, two.get(key).text];
  for (let i = 1; i <= Math.max(a.length, b.length); i++) {
    if (i <= a.length) one.set(key, 'text', from[0] + a.slice(0, i));
    if (i <= b.length) two.set(key, 'text', from[1] + b.slice(0, i));
    await vi.advanceTimersByTimeAsync(gap);
  }
}

describe('two devices, one draft: edits merge, nothing typed is lost', () => {
  it('typing on both at once, focus still in both boxes, keeps both and ends on the same text', async () => {
    const db = convex(), mac = device('mac'), phone = device('phone');
    db.join(mac.sync);
    db.join(phone.sync);
    await type(mac.store, halcyon, 'Draft typed on A');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE);
    expect(phone.store.get(halcyon).text).toBe('Draft typed on A');
    mac.sync.focus(halcyon, true);
    phone.sync.focus(halcyon, true);
    await both(mac.store, phone.store, halcyon, ' then more from A', ' and B adds this');
    await vi.advanceTimersByTimeAsync(DRAFT_IDLE - 100);
    expect(mac.store.get(halcyon).text).toBe('Draft typed on A then more from A');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE + 200);
    const text = mac.store.get(halcyon).text;
    expect(text).toBe('Draft typed on A and B adds this then more from A');
    expect(phone.store.get(halcyon).text).toBe(text);
    expect(db.rows.get(halcyon)?.text).toBe(text);
  });

  it('a draft written offline merges with the other device’s later edit when it reconnects', async () => {
    const db = convex(), mac = device('mac'), phone = device('phone');
    db.join(mac.sync);
    db.join(phone.sync);
    await type(phone.store, halcyon, 'Draft typed on A and B adds this', 10);
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE);
    expect(mac.store.get(halcyon).text).toBe('Draft typed on A and B adds this');
    db.online(mac.sync, false);
    mac.store.set(halcyon, 'text', '');
    await type(mac.store, halcyon, 'Offline draft on A, important words', 10);
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE);
    await type(phone.store, halcyon, 'Draft typed on A and B adds this plus a later edit on B', 10, 'Draft typed on A and B adds this'.length);
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE);
    expect(db.rows.get(halcyon)?.text).toBe('Draft typed on A and B adds this plus a later edit on B');
    db.online(mac.sync, true);
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE);
    expect(mac.store.get(halcyon).text).toBe('Offline draft on A, important words plus a later edit on B');
    expect(phone.store.get(halcyon).text).toBe('Offline draft on A, important words plus a later edit on B');
  });

  it('a whole offline draft and the other device’s new text are both kept, theirs first, a blank line apart', async () => {
    const db = convex(), mac = device('mac'), phone = device('phone');
    db.join(mac.sync);
    db.join(phone.sync);
    db.online(mac.sync, false);
    await type(mac.store, halcyon, 'Hold the deploy until the render is checked, then ship both PRs.', 5);
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE);
    await type(phone.store, halcyon, 'ok');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE);
    db.online(mac.sync, true);
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE);
    expect(mac.store.get(halcyon).text).toBe('ok\n\nHold the deploy until the render is checked, then ship both PRs.');
    expect(phone.store.get(halcyon).text).toBe(mac.store.get(halcyon).text);
  });

  it('a delete on one device and typing elsewhere on the other both apply', async () => {
    const db = convex(), mac = device('mac'), phone = device('phone');
    db.join(mac.sync);
    db.join(phone.sync);
    await type(mac.store, film, 'Cut it to 12 seconds and add music', 10);
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE);
    mac.store.set(film, 'text', 'Cut it to 12 seconds');
    phone.store.set(film, 'text', 'Please cut it to 12 seconds and add music');
    phone.store.set(film, 'text', 'Please, cut it to 12 seconds and add music');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE * 2);
    expect(mac.store.get(film).text).toBe('Please, cut it to 12 seconds');
    expect(phone.store.get(film).text).toBe('Please, cut it to 12 seconds');
  });

  it('never loses either side when two devices write their first draft of a chat at once', async () => {
    const db = convex(), mac = device('mac'), phone = device('phone');
    db.join(mac.sync);
    db.join(phone.sync);
    mac.store.set(halcyon, 'text', 'typed first, sent late');
    await vi.advanceTimersByTimeAsync(10);
    phone.store.set(halcyon, 'text', 'typed second');
    phone.sync.flush();
    mac.sync.flush();
    await vi.advanceTimersByTimeAsync(DRAFT_IDLE + DRAFT_DEBOUNCE);
    expect(db.rows.get(halcyon)?.text).toBe('typed second\n\ntyped first, sent late');
    expect(mac.store.get(halcyon).text).toBe('typed second\n\ntyped first, sent late');
    expect(phone.store.get(halcyon).text).toBe('typed second\n\ntyped first, sent late');
  });

  it('a draft from before syncing that differs from the table’s is kept beside it, not replaced', async () => {
    const db = convex(), phone = device('phone');
    phone.store.set(halcyon, 'text', 'older here');
    await vi.advanceTimersByTimeAsync(1000);
    db.rows.set(halcyon, { conv: halcyon, text: 'newer there', updatedAt: Date.now(), device: 'mac' });
    db.join(phone.sync);
    await vi.advanceTimersByTimeAsync(0);
    expect(phone.store.get(halcyon).text).toBe('newer there\n\nolder here');
    expect(db.rows.get(halcyon)?.text).toBe('newer there\n\nolder here');
  });

  it('killed mid-edit: what was typed but never written merges with the other device’s edit after the relaunch', async () => {
    const db = convex(), mac = device('mac'), phone = device('phone');
    db.join(mac.sync);
    db.join(phone.sync);
    await type(mac.store, halcyon, 'Plan: ship Friday', 10);
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE);
    await type(mac.store, halcyon, 'Plan: ship Friday after the render check', 10, 'Plan: ship Friday'.length);
    const left = { drafts: disk(mac.disks.drafts.raw), bases: disk(mac.disks.bases.raw) };
    db.kill(mac.sync);
    await type(phone.store, halcyon, 'Plan: ship Friday, not Monday', 10, 'Plan: ship Friday'.length);
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE);
    const again = device('mac', {}, left);
    expect(again.store.get(halcyon).text).toBe('Plan: ship Friday after the render check');
    db.join(again.sync);
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE);
    expect(again.store.get(halcyon).text).toBe('Plan: ship Friday, not Monday after the render check');
    expect(phone.store.get(halcyon).text).toBe('Plan: ship Friday, not Monday after the render check');
  });

  it('killed after its write landed but before the answer: the relaunch doesn’t type it twice', async () => {
    const db = convex(), mac = device('mac'), phone = device('phone');
    db.join(mac.sync);
    db.join(phone.sync);
    await type(mac.store, halcyon, 'Ship #301', 10);
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE);
    mac.store.set(halcyon, 'text', 'Ship #301 and #302');
    await vi.advanceTimersByTimeAsync(1);
    const left = { drafts: disk(mac.disks.drafts.raw), bases: disk(mac.disks.bases.raw) };
    mac.sync.flush();
    db.kill(mac.sync);
    phone.store.set(halcyon, 'text', 'Please ship #301 and #302');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE);
    expect(db.rows.get(halcyon)?.text).toBe('Please ship #301 and #302');
    const again = device('mac', {}, left);
    db.join(again.sync);
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE);
    expect(again.store.get(halcyon).text).toBe('Please ship #301 and #302');
    expect(db.rows.get(halcyon)?.text).toBe('Please ship #301 and #302');
  });
});

describe('focus guard', () => {
  it('lands at once while that conversation’s box isn’t focused', async () => {
    const db = convex(), mac = device('mac'), phone = device('phone');
    db.join(mac.sync);
    db.join(phone.sync);
    phone.sync.focus(film, true);
    await type(mac.store, halcyon, 'Hi');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE);
    expect(phone.store.get(halcyon).text).toBe('Hi');
  });

  it('waits while you type in that box, and lands DRAFT_IDLE after you stop', async () => {
    const db = convex(), mac = device('mac'), phone = device('phone');
    db.join(mac.sync);
    db.join(phone.sync);
    phone.sync.focus(halcyon, true);
    await type(mac.store, halcyon, 'From the Mac');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE);
    expect(phone.store.get(halcyon).text).toBe('');
    await vi.advanceTimersByTimeAsync(DRAFT_IDLE);
    expect(phone.store.get(halcyon).text).toBe('From the Mac');
  });

  it('never changes the text under your cursor while you keep typing', async () => {
    const db = convex(), mac = device('mac'), phone = device('phone');
    db.join(mac.sync);
    db.join(phone.sync);
    await type(mac.store, halcyon, 'Mac text');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE);
    phone.sync.focus(halcyon, true);
    phone.store.set(halcyon, 'text', 'Mac text, phone');
    await vi.advanceTimersByTimeAsync(100);
    mac.store.set(halcyon, 'text', 'Mac text again');
    mac.sync.flush();
    const seen: string[] = [];
    for (let i = 0; i < 20; i++) {
      phone.store.set(halcyon, 'text', `Mac text, phone ${i}`);
      await vi.advanceTimersByTimeAsync(250);
      seen.push(phone.store.get(halcyon).text);
    }
    expect(seen.every((t, i) => t === `Mac text, phone ${i}`)).toBe(true);
    await vi.advanceTimersByTimeAsync(DRAFT_IDLE + DRAFT_DEBOUNCE);
    expect(mac.store.get(halcyon).text).toBe('Mac text again, phone 19');
    expect(phone.store.get(halcyon).text).toBe('Mac text again, phone 19');
  });

  it('lands as soon as you leave the box', async () => {
    const db = convex(), mac = device('mac'), phone = device('phone');
    db.join(mac.sync);
    db.join(phone.sync);
    phone.sync.focus(halcyon, true);
    await type(mac.store, halcyon, 'Hello');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE);
    expect(phone.store.get(halcyon).text).toBe('');
    phone.sync.focus(halcyon, false);
    expect(phone.store.get(halcyon).text).toBe('Hello');
  });

  it('marks text from the other device for the composer’s caret until it’s typed over here', async () => {
    const db = convex(), mac = device('mac'), phone = device('phone');
    db.join(mac.sync);
    db.join(phone.sync);
    await type(mac.store, halcyon, 'From the Mac');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE);
    expect(phone.store.arrived(halcyon)).toBe('From the Mac');
    expect(mac.store.arrived(halcyon)).toBeUndefined();
    phone.store.set(halcyon, 'text', 'From the Mac!');
    expect(phone.store.arrived(halcyon)).toBeUndefined();
  });

  it('text from the other device doesn’t count as typing here and isn’t written back', async () => {
    const db = convex(), mac = device('mac'), phone = device('phone');
    db.join(mac.sync);
    db.join(phone.sync);
    await type(mac.store, film, 'Only once');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE * 3);
    expect(db.puts).toHaveLength(1);
  });
});

describe('moving existing drafts over', () => {
  it('uploads a draft kept before syncing when Convex has none, dated when it was typed', async () => {
    const db = convex(), mac = device('mac', { [halcyon]: ['Kept since yesterday', T0 - 86_400_000], [slackDm]: ['Never leaves', T0 - 3_600_000] });
    db.join(mac.sync);
    expect(db.puts).toEqual([{ conv: halcyon, text: 'Kept since yesterday', base: '', updatedAt: T0 - 86_400_000, device: 'mac' }]);
  });

  it('keeps a different remote draft beside it, and only uploads once', async () => {
    const db = convex(), mac = device('mac', { [halcyon]: ['Old local', T0 - 60_000], [film]: ['Film local', T0 - 60_000] });
    db.rows.set(halcyon, { conv: halcyon, text: 'Newer from the phone', updatedAt: T0 - 1000, device: 'phone' });
    db.join(mac.sync);
    db.deliver();
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE);
    db.deliver();
    expect(mac.store.get(halcyon).text).toBe('Newer from the phone\n\nOld local');
    expect(db.puts.map((p) => p.text)).toEqual(['Newer from the phone\n\nOld local', 'Film local']);
  });

  it('doesn’t bring back a draft the other device has since sent', async () => {
    const db = convex(), mac = device('mac', { [halcyon]: ['Sent from the phone since', T0 - 60_000] });
    db.rows.set(halcyon, { conv: halcyon, text: '', updatedAt: T0 - 1000, device: 'phone' });
    db.join(mac.sync);
    expect(mac.store.get(halcyon).text).toBe('');
    expect(db.puts).toEqual([]);
  });
});

describe('switching accounts on the phone', () => {
  it('catches up only the open account’s drafts, on that account’s bases', async () => {
    const work = convex(), home = convex(), phone = device('phone');
    work.join(phone.sync);
    await type(phone.store, halcyon, 'Ship the hero cut');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE);
    await type(phone.store, crew, 'Waiting on review', 80);
    const workDisks = phone.disks, homeDisks = { drafts: disk(), bases: disk() };
    phone.sync.flush();
    work.kill(phone.sync);
    phone.store.reopen(homeDisks.drafts);
    phone.sync.reopen(homeDisks.bases);
    expect(work.rows.get(crew)?.text).toBe('Waiting on review');
    home.join(phone.sync);
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE * 2);
    expect(home.puts).toEqual([]);
    expect(phone.store.get(halcyon).text).toBe('');
    await type(phone.store, film, 'Trim the intro');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE);
    expect(home.puts.map((p) => p.conv)).toEqual([film]);
    expect(homeDisks.bases.raw).toContain('Trim the intro');
    expect(workDisks.bases.raw).not.toContain('Trim the intro');
    expect(work.rows.has(film)).toBe(false);
  });
});

