// The window shell: the page mounts the mission workspace.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(resolve(import.meta.dirname, path), 'utf8');
const app = read('App.tsx');

describe('window shell', () => {
  it('mounts the mission workspace with desktop chrome above the workspace content', () => {
    const commandCenter = read('command-center/CommandCenterApp.tsx');
    const mission = read('command-center/views/MissionControlView.tsx');
    // The chrome moved out of the view into KeplerTopBar; the view renders it first, then the workspace.
    const topbar = mission.indexOf('<KeplerTopBar');
    const workspace = mission.indexOf('<main className="kp-center ag-center"');
    expect(app).toContain('return <CommandCenterApp />');
    expect(commandCenter).toContain('<MissionControlView');
    expect(topbar).toBeGreaterThan(-1);
    expect(workspace).toBeGreaterThan(topbar);
    expect(mission).toContain('aria-label="Active Engineering Workspace"');
  });
});
