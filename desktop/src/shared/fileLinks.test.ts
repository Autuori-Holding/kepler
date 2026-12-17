import { describe, expect, it } from 'vitest';
import { fileKey, freshLinks, linkHour, LINK_WINDOW_MS, refusesWindow, relinked } from './fileLinks';

const SITE = 'https://kepler-test.convex.site';
const slack = (u: string, e: number, s = 'sig') => `${SITE}/slack/file?c=conn1&u=${u}&e=${e}&s=${s}`;
const image = (f: string, e: number, s = 'sig') => `${SITE}/inbox/image?f=${f}&e=${e}&s=${s}`;

describe('file links', () => {
  it('numbers link windows by the hour', () => {
    expect(LINK_WINDOW_MS).toBe(3_600_000);
    expect(linkHour(Date.parse('2026-11-14T18:59:59Z'))).toBe(linkHour(Date.parse('2026-11-14T18:00:00Z')));
    expect(linkHour(Date.parse('2026-11-14T19:00:00Z'))).toBe(linkHour(Date.parse('2026-11-14T18:00:00Z')) + 1);
  });

  it('names the file a signed link points at, whatever its expiry and signature', () => {
    expect(fileKey(slack('dTE', 1, 'a'))).toBe(fileKey(slack('dTE', 2, 'b')));
    expect(fileKey(image('kg1', 1, 'a'))).toBe(fileKey(image('kg1', 2, 'b')));
    expect(fileKey(slack('dTE', 1))).not.toBe(fileKey(slack('dTI', 1)));
    expect(fileKey(image('kg1', 1))).not.toBe(fileKey(image('kg2', 1)));
    expect(fileKey(image('kg1', 1).replace(SITE, 'https://other.example'))).not.toBe(fileKey(image('kg1', 1)));
    expect(fileKey('https://example.com/shot.png')).toBeNull();
    expect(fileKey('file:///tmp/clip.mov')).toBeNull();
    expect(fileKey('not a url')).toBeNull();
    expect(fileKey(undefined)).toBeNull();
  });

  it('swaps a link for the newest one held for the same file, and leaves the rest alone', () => {
    const fresh = freshLinks([slack('dTE', 3, 'new'), slack('dTE', 2, 'mid'), image('kg1', 5, 'img'), undefined, 'https://example.com/a.png']);
    expect(fresh(slack('dTE', 1, 'old'))).toBe(slack('dTE', 3, 'new'));
    expect(fresh(slack('dTE', 4, 'newer'))).toBe(slack('dTE', 4, 'newer'));
    expect(fresh(image('kg1', 1))).toBe(image('kg1', 5, 'img'));
    expect(fresh(image('kg2', 1))).toBe(image('kg2', 1));
    expect(fresh('https://example.com/a.png')).toBe('https://example.com/a.png');
    expect(fresh(undefined)).toBeUndefined();
  });

  it('relinks a picture or video, keeping everything else on it', () => {
    const fresh = freshLinks([slack('full', 9), slack('thumb', 9), slack('mp4', 9)]);
    expect(relinked({ url: slack('full', 1), thumb: slack('thumb', 1), video: slack('mp4', 1), width: 4, link: 'https://example.slack.com/files/V1' }, fresh)).toEqual({ url: slack('full', 9), thumb: slack('thumb', 9), video: slack('mp4', 9), width: 4, link: 'https://example.slack.com/files/V1' });
    expect(relinked({ url: 'https://example.com/a.png' }, fresh)).toEqual({ url: 'https://example.com/a.png' });
  });

  it('tells a backend that refuses the link window from any other failure', () => {
    expect(refusesWindow(new Error('[Request ID: x] Server Error\nArgumentValidationError: Object contains extra field `window` that is not in the validator.'))).toBe(true);
    expect(refusesWindow(new Error('ArgumentValidationError: Object contains extra field `text` that is not in the validator.'))).toBe(false);
    expect(refusesWindow(new Error('Server Error'))).toBe(false);
    expect(refusesWindow('extra field window')).toBe(false);
  });
});
