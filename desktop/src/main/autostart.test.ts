import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { autostartCommand, autostartEntry, setAutostart } from './autostart';

describe('launch at login on Linux', () => {
  it('starts the AppImage itself when Kepler runs from one, else the binary', () => {
    expect(autostartCommand({ APPIMAGE: '/home/ana/Apps/kepler.AppImage' }, '/tmp/.mount_keplerAb/kepler')).toBe('/home/ana/Apps/kepler.AppImage');
    expect(autostartCommand({}, '/opt/kepler/kepler')).toBe('/opt/kepler/kepler');
  });

  it('writes an XDG autostart entry, quoting a path with spaces', () => {
    expect(autostartEntry('/opt/kepler/kepler')).toContain('\nExec=/opt/kepler/kepler\n');
    expect(autostartEntry('/home/ana/My Apps/kepler 100%.AppImage')).toContain('\nExec="/home/ana/My Apps/kepler 100%%.AppImage"\n');
    expect(autostartEntry('/opt/kepler/kepler')).toMatch(/^\[Desktop Entry\]\nType=Application\nName=Kepler\n/);
  });

  it('turns on and off by adding and removing ~/.config/autostart/kepler.desktop', () => {
    const home = mkdtempSync(join(tmpdir(), 'kepler-autostart-')), env = { XDG_CONFIG_HOME: home };
    const file = join(home, 'autostart', 'kepler.desktop');
    setAutostart(true, env, '/opt/kepler/kepler');
    expect(readFileSync(file, 'utf8')).toContain('Exec=/opt/kepler/kepler');
    setAutostart(false, env, '/opt/kepler/kepler');
    expect(existsSync(file)).toBe(false);
    setAutostart(false, env, '/opt/kepler/kepler');
  });
});
