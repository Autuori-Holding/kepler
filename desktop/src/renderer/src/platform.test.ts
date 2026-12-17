import { describe, expect, it } from 'vitest';
import { LANGUAGES, setLanguage, t, type Key } from '../../shared/i18n';
import { catalogs } from '../../shared/i18n/locales';
import { onThis, thisDevice } from './platform';

describe('thisDevice', () => {
  it('names the computer Kepler runs on by its platform, as the Mac in a browser', () => {
    setLanguage('en');
    expect(thisDevice('mac')).toBe('This Mac');
    expect(thisDevice('windows')).toBe('This PC');
    expect(thisDevice('linux')).toBe('This computer');
    expect(thisDevice('web')).toBe('This Mac');
  });

  it('says it in every language, never calling a PC a Mac', () => {
    for (const l of LANGUAGES) {
      setLanguage(l);
      expect(thisDevice('windows'), l).toBe(catalogs[l]['settings.devices.thisPc']);
      expect(thisDevice('linux'), l).toBe(catalogs[l]['settings.devices.thisComputer']);
      expect(thisDevice('windows'), l).not.toMatch(/mac/i);
      expect(thisDevice('linux'), l).not.toMatch(/mac/i);
    }
    setLanguage('en');
  });
});

/** Each message that names the computer Kepler runs on, as its Mac, PC and computer wordings. */
const NAMED: [Key, Key, Key][] = [
  ['settings.profile.accountsMac', 'settings.profile.accountsPc', 'settings.profile.accountsComputer'],
  ['settings.profile.accountsNote', 'settings.profile.accountsNotePc', 'settings.profile.accountsNoteComputer'],
  ['shell.conn.waits', 'shell.conn.waitsPc', 'shell.conn.waitsComputer'],
  ['docs.savedOnMac', 'docs.savedOnPc', 'docs.savedOnComputer'],
  ['docs.waitingSync', 'docs.waitingSyncPc', 'docs.waitingSyncComputer'],
  ['docs.upload.waiting', 'docs.upload.waitingPc', 'docs.upload.waitingComputer'],
  ['agents.upload.gone', 'agents.upload.gonePc', 'agents.upload.goneComputer'],
];

describe('messages that name this computer', () => {
  it('pick the PC wording on Windows and the computer wording on Linux', () => {
    for (const [mac, pc, computer] of NAMED) {
      expect(onThis(mac, pc, computer, 'mac')).toBe(mac);
      expect(onThis(mac, pc, computer, 'web')).toBe(mac);
      expect(onThis(mac, pc, computer, 'windows')).toBe(pc);
      expect(onThis(mac, pc, computer, 'linux')).toBe(computer);
    }
  });

  it('never call a PC or a Linux computer a Mac, in any language', () => {
    for (const l of LANGUAGES) {
      for (const [mac, pc, computer] of NAMED) {
        expect(catalogs[l][mac], `${l} ${mac}`).toMatch(/Mac/);
        expect(catalogs[l][pc], `${l} ${pc}`).not.toMatch(/Mac/);
        expect(catalogs[l][computer], `${l} ${computer}`).not.toMatch(/Mac/);
      }
      setLanguage(l);
      for (const key of ['shell.acct.signOutBody', 'shell.acct.signOutSwitch', 'shell.acct.signOutBack'] as Key[]) {
        const text = t(key, { device: thisDevice('windows'), name: 'Studio' });
        expect(text, `${l} ${key}`).toContain(thisDevice('windows'));
        expect(text, `${l} ${key}`).not.toMatch(/Mac/);
      }
    }
    setLanguage('en');
  });
});
