import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AttachmentChip } from './AttachmentChip';

describe('an attachment chip', () => {
  it('shows a picture that is still in the composer', () => {
    const out = renderToStaticMarkup(<AttachmentChip attachment={{ name: 'shot.png', mimeType: 'image/png', dataBase64: 'AAAA' }} />);
    expect(out).toContain('src="data:image/png;base64,AAAA"');
    expect(out).toContain('has-thumb');
  });

  it('shows the name of a kept picture until its bytes arrive, and of any other file', () => {
    const kept = renderToStaticMarkup(<AttachmentChip attachment={{ name: 'shot.png', mimeType: 'image/png', url: '/api/v1/brain/stream/turns/t/attachments/a' }} />);
    expect(kept).toContain('shot.png');
    expect(kept).not.toContain('<img');
    const text = renderToStaticMarkup(<AttachmentChip attachment={{ name: 'notes.txt', mimeType: 'text/plain' }} />);
    expect(text).toContain('notes.txt');
    expect(text).not.toContain('<img');
  });
});
