// Pairing a new device on the Mac: the main process asks first in its own dialog, Cancel is the default, and only a yes
// reaches the deployment (session.ts pairingCode).
import { beforeEach, describe, expect, it, vi } from 'vitest';

const shown: { win: unknown; options: Electron.MessageBoxOptions }[] = [];
let answer = 0;
let release: () => void = () => undefined;
let held = false;

vi.mock('electron', () => ({
  dialog: {
    showMessageBox: async (...args: unknown[]) => {
      const [win, options] = args.length === 2 ? args : [null, args[0]];
      shown.push({ win, options: options as Electron.MessageBoxOptions });
      if (held) await new Promise<void>((r) => (release = r));
      return { response: answer, checkboxChecked: false };
    },
  },
}));

const pairingCode = vi.fn(async (): Promise<{ code: string; expiresAt: number } | string> => ({ code: 'K7QM-4XRP', expiresAt: 1_700_000_600_000 }));
vi.mock('./session', () => ({ pairingCode: () => pairingCode() }));

const { pairDevice } = await import('./pairing');

beforeEach(() => {
  shown.length = 0;
  answer = 0;
  held = false;
  pairingCode.mockClear();
});

describe('pairDevice', () => {
  it('asks over the window first, with Cancel as the default, then answers the code', async () => {
    const win = { id: 1 };
    expect(await pairDevice(win as never)).toEqual({ code: 'K7QM-4XRP', expiresAt: 1_700_000_600_000 });
    expect(shown).toHaveLength(1);
    expect(shown[0].win).toBe(win);
    expect(shown[0].options).toMatchObject({ message: 'Pair a new device?', buttons: ['Show a code', 'Cancel'], defaultId: 1, cancelId: 1 });
    expect(pairingCode).toHaveBeenCalledTimes(1);
  });

  it('starts nothing when the person says no', async () => {
    answer = 1;
    expect(await pairDevice(null)).toBeNull();
    expect(shown).toHaveLength(1);
    expect(pairingCode).not.toHaveBeenCalled();
  });

  it('hands back why pairing couldn’t start', async () => {
    pairingCode.mockResolvedValueOnce('Update Kepler on this device to pair a new device.');
    expect(await pairDevice(null)).toEqual({ error: 'Update Kepler on this device to pair a new device.' });
  });

  it('shows one dialog at a time: a second ask while it’s open shares its answer', async () => {
    held = true;
    const first = pairDevice(null), second = pairDevice(null);
    await vi.waitFor(() => expect(shown).toHaveLength(1));
    release();
    expect(await first).toEqual(await second);
    expect(pairingCode).toHaveBeenCalledTimes(1);
    held = false;
    await pairDevice(null);
    expect(shown).toHaveLength(2);
  });
});
