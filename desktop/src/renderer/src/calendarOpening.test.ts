// @vitest-environment jsdom
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.TZ = 'America/New_York';
  vi.useFakeTimers({ toFake: ['Date'] });
});

vi.mock('./data', () => ({
  act: vi.fn(() => Promise.resolve(null)),
  run: vi.fn(() => Promise.resolve(null)),
  getModel: vi.fn(),
  useModel: vi.fn(),
  useConn: () => ({ ready: true, error: null }),
  useAgentConn: () => null,
}));

const local = (month: number, day: number, hour: number, minute = 0) => new Date(2026, month - 1, day, hour, minute);
const dayOf = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** A fresh launch of the window: every module loads again over what localStorage kept. */
async function launch(at: Date) {
  vi.setSystemTime(at);
  vi.resetModules();
  const store = await import('./store');
  const actions = await import('./actions');
  const { tabsStore } = await import('./tabsStore');
  const recordView = () => {
    const ui = store.getUI();
    tabsStore.setView({ calView: ui.calView, anchor: actions.savedAnchor(ui.anchor) });
  };
  const openAt = () => actions.loadAnchor(tabsStore.takeView()?.anchor);
  return { ...store, ...actions, tabsStore, recordView, openAt };
}

beforeEach(() => localStorage.clear());
afterAll(() => vi.useRealTimers());

describe('the calendar date across launches in America/New_York', () => {
  it('opens on today after you looked two weeks ahead in an earlier run', async () => {
    const monday = await launch(local(11, 23, 9));
    monday.tabsStore.open({ kind: 'cal' });
    monday.setUI({ page: 'cal', calView: 'week' });
    monday.shiftView(1);
    monday.shiftView(1);
    monday.recordView();
    expect(dayOf(monday.getUI().anchor)).toBe('2026-12-07');

    const wednesday = await launch(local(11, 25, 7, 30));
    const opened = wednesday.openAt();
    expect(dayOf(opened)).toBe('2026-11-25');
    wednesday.setUI({ page: 'cal', calView: 'week', anchor: opened });
    expect(wednesday.visDays().map((d) => dayOf(d.getTime()))).toEqual(['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27', '2026-11-28', '2026-11-29']);
  });

  it('forgets a date an older Kepler stored for the calendar tab', async () => {
    localStorage.setItem('kepler.tabs', JSON.stringify({ version: 1, tabs: [{ kind: 'cal' }], active: 'cal' }));
    localStorage.setItem('kepler.tabViews', JSON.stringify({ version: 1, views: { cal: { calView: 'week', anchor: local(12, 7, 0).getTime() } } }));
    const app = await launch(local(11, 25, 7, 30));
    expect(dayOf(app.openAt())).toBe('2026-11-25');
    expect(localStorage.getItem('kepler.tabViews')).toBe(JSON.stringify({ version: 1, views: { cal: { calView: 'week' } } }));
  });

  it('keeps where you went when you switch away and back in the same run', async () => {
    const app = await launch(local(11, 25, 9));
    app.tabsStore.open({ kind: 'cal' });
    app.setUI({ page: 'cal', calView: 'week' });
    app.shiftView(1);
    app.shiftView(1);
    app.recordView();
    app.tabsStore.add({ kind: 'tasks' });
    app.setUI({ page: 'tasks', anchor: app.openAt() });
    app.recordView();
    app.tabsStore.select('cal');
    expect(dayOf(app.openAt())).toBe('2026-12-09');
  });

  it('opens on the local day in the evening, when UTC is already tomorrow', async () => {
    const evening = local(11, 25, 20);
    expect(evening.getUTCDate()).toBe(26);
    const app = await launch(evening);
    expect(dayOf(app.openAt())).toBe('2026-11-25');
    app.tabsStore.open({ kind: 'cal' });
    app.setUI({ page: 'cal', calView: 'week' });
    app.shiftView(1);
    app.recordView();
    vi.setSystemTime(local(11, 25, 23, 50));
    app.tabsStore.add({ kind: 'tasks' });
    app.tabsStore.select('cal');
    expect(dayOf(app.openAt())).toBe('2026-12-02');
  });

  it('goes back to today at local midnight, in the open calendar and in a tab you come back to', async () => {
    const app = await launch(local(11, 25, 23, 30));
    app.tabsStore.open({ kind: 'cal' });
    app.setUI({ page: 'cal', calView: 'week' });
    app.shiftView(1);
    app.shiftView(1);
    app.recordView();
    app.tabsStore.add({ kind: 'tasks' });
    app.tabsStore.select('cal');
    vi.setSystemTime(local(11, 26, 0, 1));
    expect(dayOf(app.openAt())).toBe('2026-11-26');
    app.setUI({ anchor: local(12, 9, 0).getTime() });
    app.rollToday();
    expect(dayOf(app.getUI().anchor)).toBe('2026-11-26');
  });
});
