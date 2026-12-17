import { afterEach, describe, expect, it } from 'vitest';
import { captainUrl } from './captains';
import { capyApiSettings, capyCodeOf, capyCodePage, capyCodeUrl, capyIssueUrl, capyPage, capyThreads } from './capyLinks';
import { capyHost, capyServerOf } from './capyServer';
import { CAPY_API, CAPY_WEB, capyWeb, setCapyWeb } from './config';
import { driveFileUrl, openDriveUrl } from './driveFiles';
import { flightLink, flightSeek, type FlightGroup, type FlightRow } from './inFlight';
import { parseMarkdown } from './markdown';
import { withRefs } from './refs';
import type { Captain } from './captains';

// The opt-in Capy server (Settings → Agents → Capy → Advanced). Empty, every link is what Kepler built before it existed;
// set, every link is on its web address, and links on capy.ai still parse. example.com stands in for any other Capy.

const SERVER = { web: 'https://capy.example.com', api: 'https://api.capy.example.com/api/v1' };

const captain: Captain = { id: 'cap1', name: 'Halcyon', color: '#5AAB6B', avatar: { emoji: '⚙️' }, status: 'working', needsYou: false, crewNeedsYou: 0, crewCount: 2, unread: false, lastActivityAt: 0 };
const crewGroup: FlightGroup = { key: 'cap1', name: 'Halcyon', captain, rows: [] };
const mineGroup: FlightGroup = { key: 'issues', name: 'Your tasks', issues: true, rows: [] };
const issueRow: FlightRow = { key: 'iss1', title: 'Footer', status: 'working', summary: '', issue: { code: 'ORB-47', state: 'In progress' } };
const threadRow: FlightRow = { key: 'jam_thread1', title: 'Footer', status: 'working', summary: '' };
const linkOf = (text: string) => {
  const [b] = withRefs(parseMarkdown(text), text);
  return b?.kind === 'p' ? b.parts.flatMap((p) => (p.kind === 'link' ? [p.url] : []))[0] : undefined;
};

/** Every Capy page Kepler builds, for one set of ids. */
const everyLink = async () => ({
  captain: captainUrl('jam_1'),
  issue: capyIssueUrl('ORB-47'),
  threads: capyThreads(),
  apiSettings: capyApiSettings(),
  code: capyCodeUrl('ORB-4'),
  pageIssue: capyPage({ issue: 'LUM-1' }),
  pageThread: capyPage({ thread: 'jam_2' }),
  codePage: await capyCodePage('ORB-905', async () => ({ thread: 'jam_905' })),
  drivePersonal: driveFileUrl({ location: 'user-juniper', path: 'a.md' }),
  driveOrg: driveFileUrl({ location: 'org-lumen', path: 'a.md' }),
  driveProject: driveFileUrl({ location: 'project-orbit', path: 'a.md' }, [], [{ id: 'proj_1', name: 'Orbit' }]),
  driveCaptain: driveFileUrl({ location: 'captain-halcyon', path: 'a.md' }, [{ id: 'jam_h', name: 'Halcyon' }]),
  driveHome: driveFileUrl({ location: '', path: '' }),
  driveOpened: await openDriveUrl({ location: 'project-orbit', path: 'b.md' }, [], { capyProjects: async () => [{ id: 'proj_1', name: 'Orbit' }] }),
  flightIssue: flightLink(issueRow),
  flightThread: flightLink(threadRow),
  seekFallback: flightSeek(threadRow, crewGroup, []),
  seekWeb: flightSeek(issueRow, mineGroup, []),
  refCode: linkOf('See ORB-47 now'),
});

afterEach(() => setCapyWeb(null));

describe('the Capy server setting', () => {
  it('empty, builds exactly the links Kepler built before it existed', async () => {
    expect(capyWeb()).toBe('https://capy.ai');
    expect(await everyLink()).toEqual({
      captain: 'https://capy.ai/thread/jam_1',
      issue: 'https://capy.ai/issues/ORB-47',
      threads: 'https://capy.ai/threads',
      apiSettings: 'https://capy.ai/settings/api',
      code: 'https://capy.ai/threads?code=ORB-4',
      pageIssue: 'https://capy.ai/issues/LUM-1',
      pageThread: 'https://capy.ai/thread/jam_2',
      codePage: 'https://capy.ai/thread/jam_905',
      drivePersonal: 'https://capy.ai/drive/personal?file=a.md',
      driveOrg: 'https://capy.ai/drive/organization?file=a.md',
      driveProject: 'https://capy.ai/project/proj_1/drive/shared?file=a.md',
      driveCaptain: 'https://capy.ai/thread/jam_h?pane=drive-file%3Aa.md',
      driveHome: 'https://capy.ai/drive',
      driveOpened: 'https://capy.ai/project/proj_1/drive/shared?file=b.md',
      flightIssue: 'https://capy.ai/issues/ORB-47',
      flightThread: 'https://capy.ai/thread/jam_thread1',
      seekFallback: { kind: 'captain', captainId: 'cap1', threads: ['jam_thread1'], fallback: 'https://capy.ai/thread/jam_thread1' },
      seekWeb: { kind: 'web', url: 'https://capy.ai/issues/ORB-47' },
      refCode: 'https://capy.ai/threads?code=ORB-47',
    });
    setCapyWeb('');
    expect(capyWeb()).toBe(CAPY_WEB);
  });

  it('set, builds every link on the server’s web address', async () => {
    setCapyWeb(SERVER.web);
    const links = await everyLink();
    const urls = Object.values(links).flatMap((v) => (typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).filter((x): x is string => typeof x === 'string' && x.startsWith('http')) : []));
    expect(urls).toHaveLength(19);
    for (const url of urls) expect(new URL(url).origin, url).toBe(SERVER.web);
    expect(links.captain).toBe('https://capy.example.com/thread/jam_1');
    expect(links.driveOpened).toBe('https://capy.example.com/project/proj_1/drive/shared?file=b.md');
    expect(JSON.stringify(links)).not.toContain('capy.ai');
  });

  it('set, reads codes in links on the server and on capy.ai, and on no other host', () => {
    expect(capyCodeOf('https://capy.example.com/threads?code=ORB-4')).toBeNull();
    setCapyWeb(SERVER.web);
    expect(capyCodeOf('https://capy.example.com/threads?code=ORB-4')).toBe('ORB-4');
    expect(capyCodeOf('https://capy.example.com/thread/orb-4')).toBe('ORB-4');
    expect(capyCodeOf('https://capy.ai/threads?code=ORB-4')).toBe('ORB-4');
    expect(capyCodeOf('https://capy.example.com.evil.example/threads?code=ORB-4')).toBeNull();
    expect(capyCodeOf('https://other.example.com/threads?code=ORB-4')).toBeNull();
    expect(capyCodeOf(capyCodeUrl('LUM-9'))).toBe('LUM-9');
  });

  it('asks Capy again for a code once the server changes, so a page never opens on the wrong one', async () => {
    let asked = 0;
    const resolve = async () => (asked++, { issue: 'ORB-906' });
    expect(await capyCodePage('ORB-906', resolve)).toBe('https://capy.ai/issues/ORB-906');
    setCapyWeb(SERVER.web);
    expect(await capyCodePage('ORB-906', resolve)).toBe('https://capy.example.com/issues/ORB-906');
    expect(asked).toBe(2);
  });
});

describe('capyServerOf: what the two fields accept', () => {
  it('stores nothing when both are empty, or name Capy’s own servers', () => {
    expect(capyServerOf('', '')).toEqual({ server: null });
    expect(capyServerOf('  ', ' ')).toEqual({ server: null });
    expect(capyServerOf('https://capy.ai/', `${CAPY_API}/`)).toEqual({ server: null });
  });

  it('takes two https addresses, keeping the web origin and the API path without a trailing slash', () => {
    expect(capyServerOf(' https://capy.example.com/ ', 'https://api.capy.example.com/api/v1/ ')).toEqual({ server: SERVER });
    expect(capyServerOf('https://capy.example.com:8443', 'https://capy.example.com:8443/api/v1')).toEqual({ server: { web: 'https://capy.example.com:8443', api: 'https://capy.example.com:8443/api/v1' } });
  });

  it('wants both or neither', () => {
    expect(capyServerOf(SERVER.web, '')).toEqual({ problem: 'both' });
    expect(capyServerOf('', SERVER.api)).toEqual({ problem: 'both' });
  });

  it('takes only https, with no user, query or fragment', () => {
    for (const bad of ['http://capy.example.com', 'capy.example.com', 'ftp://capy.example.com', 'javascript:alert(1)', 'https://user:pw@localhost', 'https://capy.example.com/?x=1', 'https://capy.example.com/#top', 'https://capy.example.com/?', 'not a url'])
      expect(capyServerOf(bad, SERVER.api), bad).toEqual({ problem: 'https' });
    expect(capyServerOf(SERVER.web, 'http://api.capy.example.com/api/v1')).toEqual({ problem: 'https' });
  });

  it('wants the web address without a path', () => {
    expect(capyServerOf('https://capy.example.com/thread/jam_1', SERVER.api)).toEqual({ problem: 'web' });
  });

  it('names a server by its host', () => {
    expect(capyHost(SERVER.api)).toBe('api.capy.example.com');
    expect(capyHost(CAPY_API)).toBe('api.capy.ai');
  });
});
