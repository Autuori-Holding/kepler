import { describe, expect, it } from 'vitest';
import type { CloudOvhStatus } from '../../../../shared/commandCenter';
import { CLOUD_TABS, statusRows } from './CloudView';

const status: CloudOvhStatus = {
  status: 'ok',
  os: 'Debian',
  hostname: 'h',
  kernel: 'k',
  uptime: 'u',
  ip: '10.0.0.1',
  ram: '1Gi/2Gi',
  disk: '5G/10G',
  cpu: '4',
  arch: false,
  services: { docker: true, ssh: true, ufw: false, fail2ban: false },
  username: 'admin',
};

describe('cloud host rows', () => {
  it('says whether the host runs Arch Linux instead of printing a made-up CPU architecture', () => {
    const rows = Object.fromEntries(statusRows(status));
    expect(rows['Arch Linux']).toBe('no');
    expect(rows.Arch).toBeUndefined();
    expect(Object.fromEntries(statusRows({ ...status, arch: true }))['Arch Linux']).toBe('yes');
    expect(JSON.stringify(rows)).not.toContain('x86_64');
  });
});

describe('cloud tabs', () => {
  it('offers only tabs that do something: no billing placeholder', () => {
    expect(CLOUD_TABS.map(([id]) => id)).toEqual(['overview', 'ovh', 'gcp', 'deploys']);
  });
});
