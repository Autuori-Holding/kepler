import { ConvexError } from 'convex/values';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { FlightHide, FlightRow } from './inFlight';
import { hideFlightUndoable, useFlightHides, type IntegrationsSource, type MoveUndoUi } from './integrations';

let stack: (() => Promise<boolean>)[];
let ui: MoveUndoUi & { invalidateToastUndo: Mock<() => void>; moved: Mock<(text: string) => void>; failed: Mock<(text: string) => void> };
const undo = () => stack.pop()!();

beforeEach(() => {
  vi.useFakeTimers();
  stack = [];
  ui = {
    pushUndoStep: (revert) => {
      stack.push(revert);
      return () => {
        const i = stack.indexOf(revert);
        if (i >= 0) stack.splice(i, 1);
      };
    },
    invalidateToastUndo: vi.fn<() => void>(),
    moved: vi.fn<(text: string) => void>(),
    failed: vi.fn<(text: string) => void>(),
  };
});
afterEach(() => {
  vi.runAllTimers();
  vi.useRealTimers();
});

describe('clearing an In flight row, undoably', () => {
  const row: FlightRow = { key: 'th_a', title: 'Kepler: focus mode', status: 'waiting', summary: '', since: 50 };
  const hide: FlightHide = { row: 'th_a', at: 50, status: 'waiting' };
  const hidden = (stored: FlightHide[] = []) => renderToStaticMarkup(createElement(() => String(useFlightHides(stored).has('th_a'))));
  const hiding = (hideFlight: (h: FlightHide) => Promise<unknown>, showFlight: (row: string) => Promise<unknown> = async () => null) =>
    ({ hideFlight: vi.fn(hideFlight), showFlight: vi.fn(showFlight) }) as unknown as IntegrationsSource & { hideFlight: Mock; showFlight: Mock };

  it('hides it at once, saves the hide for every device, and says so as one undo step; undo shows it again', async () => {
    let land!: () => void;
    const source = hiding(() => new Promise((ok) => (land = () => ok(null))));
    const marking = hideFlightUndoable(source, row, ui);
    expect(hidden()).toBe('true');
    expect(source.hideFlight.mock.calls).toEqual([[hide]]);
    expect(ui.moved).toHaveBeenCalledWith('“Kepler: focus mode” cleared');
    land();
    await marking;
    expect(hidden()).toBe('false');
    expect(hidden([hide])).toBe('true');
    expect(stack).toHaveLength(1);
    const undoing = undo();
    await Promise.resolve();
    expect(hidden([hide])).toBe('false');
    expect(await undoing).toBe(true);
    expect(source.showFlight.mock.calls).toEqual([['th_a']]);
    expect(ui.failed).not.toHaveBeenCalled();
  });

  it('clears an issue the same way, holding its state and updatedAt, and never asks Capy to change it', async () => {
    const issue: FlightRow = { key: 'i2', title: 'Design tool setup', status: 'open', summary: '', since: 70, issue: { code: 'LUM-6938', state: 'In progress' } };
    const source = Object.assign(hiding(async () => null), { setIssueState: vi.fn() });
    await hideFlightUndoable(source, issue, ui);
    expect(source.hideFlight.mock.calls).toEqual([[{ row: 'i2', at: 70, status: 'In progress' }]]);
    expect(ui.moved).toHaveBeenCalledWith('“Design tool setup” cleared');
    expect(await undo()).toBe(true);
    expect(source.showFlight.mock.calls).toEqual([['i2']]);
    expect(source.setIssueState).not.toHaveBeenCalled();
  });

  it('brings the row back, drops the undo step and the toast’s Undo, and says why when the hide can’t be saved', async () => {
    const source = hiding(async () => Promise.reject(new ConvexError('Not signed in')));
    await hideFlightUndoable(source, row, ui);
    expect(hidden()).toBe('false');
    expect(stack).toEqual([]);
    expect(ui.invalidateToastUndo).toHaveBeenCalledOnce();
    expect(ui.failed).toHaveBeenCalledWith('Couldn’t clear “Kepler: focus mode”: Not signed in');
  });

  it('says so when the undo can’t be saved, and keeps the row hidden', async () => {
    const source = hiding(async () => null, async () => Promise.reject(new ConvexError('Offline')));
    await hideFlightUndoable(source, row, ui);
    expect(await undo()).toBe(false);
    expect(hidden([hide])).toBe('true');
    expect(ui.failed).toHaveBeenCalledWith('Couldn’t bring back “Kepler: focus mode”: Offline');
  });
});
