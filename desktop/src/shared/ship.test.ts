import { describe, expect, it } from 'vitest';
import { cleanCaptainText } from './captains';
import { shipAsks, shipDecision, shipMarkers, shipReply, shipRows, stripShip } from './ship';

const marker = (o: object) => `<!-- kepler:ship ${JSON.stringify(o)} -->`;
const a = { repo: 'lumen/site', number: 244, title: 'Speaker and seek bar', sha: 'abc1234def', summary: 'Adds a speaker toggle and a seek bar to Captain audio.' };
const b = { repo: 'lumen/engine', number: 14961, title: 'Smoothness-read loop fix', summary: 'Stops the read loop from spinning.' };
const msg = `Two PRs are ready.\n\n${marker(a)}\n${marker(b)}\n\nSay ship or hold.`;

describe('ship markers', () => {
  it('reads one ship request per marker, in order, with the head sha cut to 7', () => {
    expect(shipAsks(msg)).toEqual([
      { repo: 'lumen/site', number: 244, title: 'Speaker and seek bar', summary: 'Adds a speaker toggle and a seek bar to Captain audio.', sha: 'abc1234' },
      { repo: 'lumen/engine', number: 14961, title: 'Smoothness-read loop fix', summary: 'Stops the read loop from spinning.' },
    ]);
  });

  it('skips broken, incomplete and repeated markers, and fills a missing title', () => {
    const text = ['<!-- kepler:ship {not json} -->', marker({ repo: 'nope', number: 1 }), marker({ repo: 'a/b', number: 0 }), marker({ repo: 'a/b', number: 3, sha: 'zz' }), marker({ repo: 'a/b', number: 3, title: 'again' })].join('\n');
    expect(shipAsks(text)).toEqual([{ repo: 'a/b', number: 3, title: 'a/b#3', summary: '' }]);
    expect(shipAsks('No markers here, and <!-- a plain comment -->.')).toEqual([]);
  });

  it('reads a marker that names the PR with "pr", whatever text comes before it', () => {
    const card = [{ repo: 'lumen/engine', number: 16495, title: 'lumen/engine#16495', summary: '' }];
    const m = '<!-- kepler:ship {"repo":"lumen/engine","pr":16495} -->';
    expect(shipAsks(`[engine#16495](https://github.com/lumen/engine/pull/16495) adds Grid Star Countdown. Nobody has watched it at full speed yet.\n${m}`)).toEqual(card);
    expect(shipAsks(`Two sentences on one line. Then the marker: ${m}`)).toEqual(card);
    expect(shipAsks(`Ship it? ${m} Thanks.`)).toEqual(card);
    expect(shipAsks('<!--kepler:ship{"repo":"lumen/engine","pr":16495}-->')).toEqual(card);
  });

  it('takes the PR from "number", "pr" or "url", as a number, "#N", "owner/name#N" or a GitHub link', () => {
    const ok = { repo: 'lumen/engine', number: 16495 };
    for (const fields of [
      { repo: 'lumen/engine', number: 16495 },
      { repo: 'lumen/engine', number: '16495' },
      { repo: 'lumen/engine', pr: 16495 },
      { repo: 'lumen/engine', pr: '#16495' },
      { pr: 'lumen/engine#16495' },
      { pr: 'https://github.com/lumen/engine/pull/16495' },
      { url: 'https://github.com/lumen/engine/pull/16495' },
      { url: 'github.com/lumen/engine/pull/16495/files#diff-1' },
      { repo: 'https://github.com/lumen/engine', url: 'https://github.com/Lumen/Engine/pull/16495', number: 16495 },
    ]) expect(shipAsks(marker(fields)), JSON.stringify(fields)).toMatchObject([ok]);
  });

  it('says why it skipped each broken marker', () => {
    const text = ['<!-- kepler:ship {not json} -->', '<!-- kepler:ship ["a/b", 3] -->', marker({ repo: 'a/b' }), marker({ repo: 'a/b', pr: 'soon' }), marker({ pr: 7 }), marker({ repo: 'nope', number: 1 }), marker({ repo: 'a/b', number: 3, url: 'https://github.com/a/b/pull/4' }), marker({ repo: 'a/b', url: 'https://github.com/c/d/pull/3' }), marker({ repo: 'a/b', pr: 3 })].join('\n');
    const { asks, broken } = shipMarkers(text);
    expect(asks).toEqual([{ repo: 'a/b', number: 3, title: 'a/b#3', summary: '' }]);
    expect(broken.map((b) => b.slice(b.lastIndexOf('-->: ') + 5))).toEqual(['not JSON', 'not a JSON object', 'no "number", "pr" or "url"', 'no PR number in "number", "pr" or "url"', 'no "repo"', '"repo" isn\'t owner/name', 'its fields name different pull requests', 'its fields name different pull requests']);
    expect(shipMarkers(msg).broken).toEqual([]);
    expect(stripShip(text)).not.toContain('kepler:ship');
  });

  it('never shows the markers as text', () => {
    expect(stripShip(msg)).not.toContain('kepler:ship');
    expect(cleanCaptainText(`<@user_01ABC> ${msg}`)).toBe('Two PRs are ready.\n\n\n\n\nSay ship or hold.');
  });

  it('answers with a fixed line and reads it back', () => {
    expect(shipReply(a, true)).toBe('ship it on lumen/site#244');
    expect(shipReply(a, false)).toBe('no on lumen/site#244');
    expect(shipDecision('ship it on lumen/site#244', a)).toBe('approved');
    expect(shipDecision('No on lumen/site#244', a)).toBe('denied');
    expect(shipDecision('ship it on lumen/site#2440', a)).toBeNull();
    expect(shipDecision('ship', a)).toBeNull();
  });
});

describe('shipRows', () => {
  it('opens every card until its own reply arrives, needs-you or not', () => {
    expect(shipRows(msg, []).map((r) => r.state)).toEqual(['open', 'open']);
  });

  it('folds an answered card and keeps its sibling open', () => {
    expect(shipRows(msg, ['ship it on lumen/site#244']).map((r) => r.state)).toEqual(['approved', 'open']);
    expect(shipRows(msg, ['ship it on lumen/site#244', 'no on lumen/engine#14961']).map((r) => r.state)).toEqual(['approved', 'denied']);
  });

  it('keeps an unanswered card open after a message of yours about something else', () => {
    expect(shipRows(msg, ['ship it on lumen/site#244', 'hold the rest']).map((r) => [r.number, r.state])).toEqual([[244, 'approved'], [14961, 'open']]);
    expect(shipRows(msg, ['ship it', 'ship it on lumen/engine#149']).map((r) => r.state)).toEqual(['open', 'open']);
  });

  it('approves every open card on a ship-them-all message, the way batches get answered, and nothing on near misses', () => {
    for (const all of ['Ship it all', 'ship all', 'i approve all', 'Yes, ship them all', 'Ship it all, then give me a recap', 'Can this improve our design? and ship all', 'approve everything']) {
      expect(shipRows(msg, [all]).map((r) => r.state), all).toEqual(['approved', 'approved']);
    }
    for (const not of ['Don’t ship all of them yet', 'should we ship all?', 'ship it', 'shipping all of it tomorrow', 'all good, ship later']) {
      expect(shipRows(msg, [not]).map((r) => r.state), not).toEqual(['open', 'open']);
    }
    expect(shipRows(msg, ['no on lumen/site#244', 'ship it all']).map((r) => r.state)).toEqual(['denied', 'approved']);
  });
});
