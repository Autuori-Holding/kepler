import { afterEach, describe, expect, it, vi } from 'vitest';
import { capyApiSettings, capyThreads, capyCodeOf, capyCodePage, capyCodeUrl, capyIssueUrl, capyPage } from './capyLinks';
import { parseMarkdown, type Block } from './markdown';
import { withRefs } from './refs';

const links = (text: string) => {
  const out: { text: string; url: string }[] = [];
  const walk = (bs: Block[]) => bs.forEach((b) => {
    const lists = b.kind === 'p' || b.kind === 'h' ? [b.parts] : b.kind === 'ul' || b.kind === 'ol' ? b.items : [];
    for (const l of lists) for (const p of l) if (p.kind === 'link') out.push({ text: p.text, url: p.url });
  });
  walk(withRefs(parseMarkdown(text), text, 'lumen/site'));
  return out;
};

/** Where a link in agent text opens once Kepler has asked Capy, with a resolver that knows LUM-7302 and ORB-4. */
const opens = (url: string) => {
  const code = capyCodeOf(url);
  return code ? capyCodePage(code, async (c) => (c === 'LUM-7302' ? { issue: c } : c === 'ORB-4' ? { thread: 'jam_01KCAPTAIN' } : c === 'HAL-4495' ? { thread: 'jam_01KCREW' } : null)) : Promise.resolve(url);
};

describe('Capy links in agent text', () => {
  it('maps every kind of reference to its href, and each code to the Capy page it opens', async () => {
    const kinds: [string, string, string][] = [
      ['Captain code ORB-4', 'https://capy.ai/threads?code=ORB-4', 'https://capy.ai/thread/jam_01KCAPTAIN'],
      ['thread code HAL-4495', 'https://capy.ai/threads?code=HAL-4495', 'https://capy.ai/thread/jam_01KCREW'],
      ['issue code LUM-7302', 'https://capy.ai/threads?code=LUM-7302', 'https://capy.ai/issues/LUM-7302'],
      ['unknown code ZZZ-1', 'https://capy.ai/threads?code=ZZZ-1', capyThreads()],
      ['PR #244', 'https://github.com/lumen/site/pull/244', 'https://github.com/lumen/site/pull/244'],
      ['commit b7ec2a8', 'https://github.com/lumen/site/commit/b7ec2a8', 'https://github.com/lumen/site/commit/b7ec2a8'],
      ['URL https://capy.ai/thread/jam_01KX', 'https://capy.ai/thread/jam_01KX', 'https://capy.ai/thread/jam_01KX'],
      ['URL https://capy.ai/thread/ORB-4', 'https://capy.ai/thread/ORB-4', 'https://capy.ai/thread/jam_01KCAPTAIN'],
      ['URL https://docs.capy.ai/api', 'https://docs.capy.ai/api', 'https://docs.capy.ai/api'],
    ];
    for (const [text, href, page] of kinds) {
      const [link] = links(text);
      expect(link?.text).toBe(text.split(' ').pop());
      expect(link?.url).toBe(href);
      expect(await opens(href)).toBe(page);
    }
  });

  it('keeps the code as the visible text, uppercase as written, and never links to a code under /thread/', () => {
    const all = links('Ask ORB-4 about LUM-7302 and HAL-4495.');
    expect(all.map((l) => l.text)).toEqual(['ORB-4', 'LUM-7302', 'HAL-4495']);
    expect(all.every((l) => !/capy\.ai\/thread\/[A-Z]/i.test(l.url))).toBe(true);
    expect(links('orb-4 and Orb-4')).toEqual([]);
  });

  it('reads a stand-in link back to its code and leaves every other link alone', () => {
    expect(capyCodeOf(capyCodeUrl('ORB-198'))).toBe('ORB-198');
    expect(capyCodeOf('https://capy.ai/threads')).toBeNull();
    expect(capyCodeOf('https://capy.ai/thread/jam_1')).toBeNull();
    expect(capyCodeOf('https://capy.ai/thread/jam_00000000000000000000FAKE02')).toBeNull();
    expect(capyCodeOf('https://capy.ai/thread/ORB-4')).toBe('ORB-4');
    expect(capyCodeOf('https://capy.ai/thread/orb-4')).toBe('ORB-4');
    expect(capyCodeOf('https://evil.test/threads?code=ORB-4')).toBeNull();
    expect(capyIssueUrl('LUM-7424')).toBe('https://capy.ai/issues/LUM-7424');
  });

  it('opens only pages Capy can show: an issue by its code, a thread by its jam id', () => {
    expect(capyPage({ issue: 'LUM-7302' })).toBe('https://capy.ai/issues/LUM-7302');
    expect(capyPage({ thread: 'jam_00000000000000000000FAKE03' })).toBe('https://capy.ai/thread/jam_00000000000000000000FAKE03');
    expect(capyPage({ thread: 'ORB-4' })).toBeNull();
    expect(capyPage({ thread: '../settings' })).toBeNull();
    expect(capyPage({ issue: 'fir/1' })).toBeNull();
    expect(capyPage(null)).toBeNull();
  });
});

describe('capyCodePage', () => {
  afterEach(() => vi.restoreAllMocks());

  it('asks Capy once per code and keeps the answer, a "not found" included', async () => {
    const resolve = vi.fn(async (c: string) => (c === 'ORB-901' ? { thread: 'jam_901' } : null));
    expect(await capyCodePage('ORB-901', resolve)).toBe('https://capy.ai/thread/jam_901');
    expect(await capyCodePage('ORB-901', resolve)).toBe('https://capy.ai/thread/jam_901');
    expect(await capyCodePage('NOPE-902', resolve)).toBe(capyThreads());
    expect(await capyCodePage('NOPE-902', resolve)).toBe(capyThreads());
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it('opens the threads list when the ask fails, and asks again next time', async () => {
    const resolve = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ issue: 'LUM-903' });
    expect(await capyCodePage('LUM-903', resolve)).toBe(capyThreads());
    expect(await capyCodePage('LUM-903', resolve)).toBe('https://capy.ai/issues/LUM-903');
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it('opens the threads list without asking before Kepler is connected', async () => {
    expect(await capyCodePage('ORB-904', undefined)).toBe(capyThreads());
  });
});

describe('Capy API settings', () => {
  // Capy mints keys only under Settings → API (docs.capy.ai/api-reference/authentication), at capy.ai/settings/api.
  it('opens the page where Capy creates API keys', () => {
    expect(capyApiSettings()).toBe('https://capy.ai/settings/api');
  });
});
