import { describe, expect, it, vi } from 'vitest';
import { canvasOriginal, downloadName, freeName, originalLink } from './downloads';
import { CANVAS_NAME } from './canvasAgent';

describe('download names', () => {
  const have = (...names: string[]) => (n: string) => names.includes(n);

  it('keeps a free name as it is', () => {
    expect(freeName('report.pdf', have())).toBe('report.pdf');
  });

  it('numbers a taken name before its extension, like browsers', () => {
    expect(freeName('report.pdf', have('report.pdf'))).toBe('report (1).pdf');
    expect(freeName('report.pdf', have('report.pdf', 'report (1).pdf', 'report (2).pdf'))).toBe('report (3).pdf');
    expect(freeName('Score v1.final.wav', have('Score v1.final.wav'))).toBe('Score v1.final (1).wav');
  });

  it('keeps a double extension whole and numbers a name without one at the end', () => {
    expect(freeName('assets.tar.gz', have('assets.tar.gz'))).toBe('assets (1).tar.gz');
    expect(freeName('README', have('README'))).toBe('README (1)');
    expect(freeName('.env', have('.env'))).toBe('.env (1)');
  });

  it('cleans a name before writing it', () => {
    expect(downloadName('../../etc/passwd')).toBe('-..-etc-passwd');
    expect(downloadName('a/b:c.png')).toBe('a-b-c.png');
    expect(downloadName('  .hidden.mp4 ')).toBe('hidden.mp4');
    expect(downloadName('\u0000')).toBe('file');
  });

  it('drops the invisible characters that could disguise an extension', () => {
    expect(downloadName('invoice\u202Efdp.command')).toBe('invoicefdp.command');
    expect(downloadName('re\u200Bport\u200D.p\uFEFFdf')).toBe('report.pdf');
    expect(downloadName('photo\u2066.jpg\u2069.app')).toBe('photo.jpg.app');
    expect(downloadName('\u00ADnotes\u061C\u180E.txt\u0085')).toBe('notes.txt');
    expect(downloadName('\u202E\u200B')).toBe('file');
  });
});

describe('the original behind a chat file', () => {
  const link = vi.fn(async (fileId: string) => `https://capy.test/${fileId}?sig=${link.mock.calls.length}`);

  it('downloads from Capy\'s link, asked for again each time so an expired one is never used', async () => {
    const get = originalLink({ name: 'x.pdf', mediaType: 'application/pdf', fileId: 'f1', preview: 'data:image/png;base64,PAGE' }, link)!;
    expect(await get()).toBe('https://capy.test/f1?sig=1');
    expect(await get()).toBe('https://capy.test/f1?sig=2');
  });

  it('never downloads a PDF\'s first-page preview', () => {
    expect(originalLink({ name: 'x.pdf', mediaType: 'application/pdf', preview: 'blob:kepler/page' }, link)).toBeNull();
  });

  it('uses this device\'s copy of a photo, video, audio or local file until Capy has one', async () => {
    expect(await originalLink({ name: 'a.png', mediaType: 'image/png', preview: 'blob:kepler/a' }, link)!()).toBe('blob:kepler/a');
    expect(await originalLink({ name: 'take 2.wav', mediaType: 'audio/wav', preview: 'blob:kepler/w' }, link)!()).toBe('blob:kepler/w');
    expect(await originalLink({ name: 'a.pdf', mediaType: 'application/pdf', preview: 'file:///tmp/a.pdf' }, link)!()).toBe('file:///tmp/a.pdf');
    expect(originalLink({ name: 'a.wav', mediaType: 'audio/wav' }, link)).toBeNull();
  });

  it(`downloads an ${CANVAS_NAME} video from its own link, not its poster`, async () => {
    const get = vi.fn(async () => ({ url: 'https://agent.test/clip.mp4?sig=new', posterUrl: 'https://agent.test/clip.jpg' }));
    const original = canvasOriginal(get);
    expect(await original()).toBe('https://agent.test/clip.mp4?sig=new');
    await original();
    expect(get).toHaveBeenCalledTimes(2);
  });
});
