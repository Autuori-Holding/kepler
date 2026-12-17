// @vitest-environment jsdom
// Drive links in any Markdown Kepler draws: a Captain's [folder/](drive://…/folder/) used to be a dead grey chip. Files and
// folders now open (in Kepler when the chat has the file's copy, else in Capy Drive), and an MP4 or MOV the chat has a copy
// of plays in place. A malformed or foreign link opens nothing.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DriveFile } from '../../shared/driveFiles';

const opened = vi.hoisted(() => [] as string[]);
vi.mock('./integrationsData', () => ({ openExternal: (url: string) => void opened.push(url), getIntegrationsSource: () => null }));

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

const { Markdown } = await import('./Markdown');

let host: HTMLDivElement, root: Root;
beforeEach(() => {
  opened.length = 0;
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const draw = async (props: Parameters<typeof Markdown>[0]) => {
  await act(async () => root.render(createElement(Markdown, props)));
  await act(async () => undefined);
};
const click = async (el: Element | null) => {
  expect(el).not.toBeNull();
  await act(async () => void el!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
  await act(async () => undefined);
};

describe('drive links in Markdown', () => {
  it("opens a Captain's folder link in Capy Drive, at the folder (the dead chip it used to be)", async () => {
    await draw({ text: 'Renders: [renders/hero-fan/](drive://user-juniper/renders/hero-fan/)' });
    expect(host.querySelector('.md-asset')).toBeNull();
    const link = host.querySelector('a.md-file');
    expect(link?.textContent).toBe('renders/hero-fan/');
    expect(link?.querySelector('.md-folder')).not.toBeNull();
    await click(link);
    expect(opened).toEqual(['https://capy.ai/drive/personal?file=renders%2Fhero-fan%2F']);
  });

  it('opens bare drive:// file links in Capy Drive in text with no chat behind it', async () => {
    await draw({ text: 'See drive://org-lumen/specs/plan.pdf.' });
    const link = host.querySelector('a.md-file');
    expect(link?.querySelector('span:last-child')?.textContent).toBe('drive://org-lumen/specs/plan.pdf');
    expect(link?.nextSibling?.textContent).toBe('.');
    await click(link);
    expect(opened).toEqual(['https://capy.ai/drive/organization?file=specs%2Fplan.pdf']);
  });

  it("hands a chat's drive files and folders to the chat's opener", async () => {
    const got: DriveFile[] = [];
    await draw({ text: '[report.pdf](drive://user-juniper/r/report.pdf) and [r/](drive://user-juniper/r/)', drive: { scope: { own: [], chat: [{ name: 'report.pdf', location: 'user-juniper', path: 'r/report.pdf', fileId: 'f-1' }] }, open: (f) => void got.push(f) } });
    for (const a of host.querySelectorAll('a.md-file')) await click(a);
    expect(got).toEqual([expect.objectContaining({ fileId: 'f-1', path: 'r/report.pdf' }), expect.objectContaining({ path: 'r/', folder: true })]);
    expect(opened).toEqual([]);
  });

  it('plays an MP4 the chat has a copy of in place, from the link the chat gives', async () => {
    const play = vi.fn(async (f: DriveFile) => `https://capy-file-bucket.s3.us-west-2.amazonaws.com/${f.fileId}.mp4`);
    await draw({ text: 'The cut: [blade-fan.mp4](drive://user-juniper/r/blade-fan.mp4)', drive: { scope: { own: [{ name: 'blade-fan.mp4', mediaType: 'video/mp4', location: 'user-juniper', path: 'r/blade-fan.mp4', fileId: 'f-clip' }], chat: [] }, open: () => undefined, play } });
    const video = host.querySelector<HTMLVideoElement>('video.md-video');
    expect(video?.getAttribute('src')).toBe('https://capy-file-bucket.s3.us-west-2.amazonaws.com/f-clip.mp4');
    expect(video?.hasAttribute('controls')).toBe(true);
    expect(play).toHaveBeenCalledOnce();
  });

  it("keeps a video the chat has no copy of as a link that opens it in Capy Drive", async () => {
    const play = vi.fn(async () => 'https://x');
    await draw({ text: '[take.mov](drive://user-juniper/r/take.mov)', drive: { scope: { own: [], chat: [] }, open: (f) => void opened.push(f.path!), play } });
    expect(host.querySelector('video')).toBeNull();
    expect(play).not.toHaveBeenCalled();
    await click(host.querySelector('a.md-file'));
    expect(opened).toEqual(['r/take.mov']);
  });

  it('opens nothing for malformed or foreign drive links', async () => {
    await draw({ text: '[up](drive://user-juniper/../secrets/) [bad](drive://user%2Fx/a/) [js](javascript://user-juniper/a/)' });
    expect(host.querySelector('a.md-file')).toBeNull();
    for (const a of host.querySelectorAll('a')) await click(a);
    expect(opened).toEqual([]);
  });
});
