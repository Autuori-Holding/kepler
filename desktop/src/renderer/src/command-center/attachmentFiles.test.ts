import { describe, expect, it } from 'vitest';
import { fitFiles, MAX_ATTACHMENTS, MAX_IMAGE_BYTES } from './attachmentFiles';

const file = (name: string, type: string, size: number) => ({ name, type, size });

describe('attachment files', () => {
  it('takes a picture up to the model limit and says why it refuses a larger one', () => {
    const { accepted, refused } = fitFiles([file('a.png', 'image/png', MAX_IMAGE_BYTES), file('b.png', 'image/png', MAX_IMAGE_BYTES + 1)], 0);
    expect(accepted.map((f) => f.name)).toEqual(['a.png']);
    expect(refused).toEqual(['b.png is 5.0 MB; the limit is 5 MB.']);
  });

  it('holds a text file to its own, smaller limit', () => {
    const { accepted, refused } = fitFiles([file('big.json', 'application/json', 3_000_001)], 0);
    expect(accepted).toEqual([]);
    expect(refused[0]).toContain('big.json');
  });

  it('counts what is already attached and refuses the rest by name', () => {
    const files = [file('1.png', 'image/png', 10), file('2.png', 'image/png', 10), file('3.png', 'image/png', 10)];
    const { accepted, refused } = fitFiles(files, MAX_ATTACHMENTS - 2);
    expect(accepted.map((f) => f.name)).toEqual(['1.png', '2.png']);
    expect(refused).toEqual([`3.png: a message takes at most ${MAX_ATTACHMENTS} files.`]);
  });

  it('names a pasted picture that has no name', () => {
    const { refused } = fitFiles([file('', 'image/png', MAX_IMAGE_BYTES + 1)], 0);
    expect(refused[0]).toContain('pasted-image.png');
  });
});
