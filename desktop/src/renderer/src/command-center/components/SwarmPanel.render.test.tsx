import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { Project } from '../../../../shared/commandCenter';
import type { AgentRow } from '../agentStatus';
import { SwarmPanel } from './SwarmPanel';

vi.mock('./AgentFace', () => ({ AgentFace: ({ name }: { name: string }) => <i aria-label={name} /> }));

const projects = [{ id: 'p1', name: 'Storefront' }] as Project[];
const row = (key: string, state: AgentRow['state'], name: string): AgentRow => ({
  key,
  state,
  name,
  faceId: key,
  projectId: 'p1',
  detail: `${name} detail`,
  at: new Date().toISOString(),
});

const render = (rows: AgentRow[]): string =>
  renderToStaticMarkup(<SwarmPanel rows={rows} projects={projects} onOpenAgents={() => undefined} onOpenBoard={() => undefined} />);

describe('SwarmPanel', () => {
  it('says nobody is working and points to the board when there are no rows', () => {
    const html = render([]);
    expect(html).toContain('Nobody is working.');
    expect(html).toContain('Open the board');
  });

  it('counts the headline states and lists what needs the owner before what is working', () => {
    const html = render([row('a', 'working', 'Builder'), row('b', 'needs_you', 'Reviewer'), row('c', 'working', 'Tester')]);
    expect(html.indexOf('Reviewer')).toBeGreaterThan(-1);
    expect(html.indexOf('Reviewer')).toBeLessThan(html.indexOf('Builder'));
    expect(html).toMatch(/is-needs_you[^>]*>.*?<b class="cc-num">1<\/b>/s);
    expect(html).toMatch(/is-working[^>]*>.*?<b class="cc-num">2<\/b>/s);
    expect(html).toContain('Storefront');
    expect(html).not.toContain('Nobody is working.');
  });
});
