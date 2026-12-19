// Which files the composer takes, and why it turns one away. A file that is dropped without a word is
// the worst answer: the owner thinks the Orchestrator saw it.

export const MAX_ATTACHMENTS = 5;
/** Pictures are limited by what the model accepts (5 MB), text files by the message size. */
export const MAX_IMAGE_BYTES = 5_000_000;
export const MAX_TEXT_BYTES = 3_000_000;

export interface Pickable {
  name: string;
  type: string;
  size: number;
}

export interface Fit<T extends Pickable> {
  accepted: T[];
  /** One sentence per file that was not taken, ready to show. */
  refused: string[];
}

export const isPicture = (type: string): boolean => /^image\/(png|jpe?g|gif|webp)$/i.test(type);

function megabytes(bytes: number): string {
  return `${(bytes / 1_000_000).toFixed(bytes % 1_000_000 === 0 ? 0 : 1)} MB`;
}

export function fitFiles<T extends Pickable>(files: T[], alreadyAttached: number): Fit<T> {
  const accepted: T[] = [];
  const refused: string[] = [];
  for (const file of files) {
    const name = file.name || 'pasted-image.png';
    if (alreadyAttached + accepted.length >= MAX_ATTACHMENTS) {
      refused.push(`${name}: a message takes at most ${MAX_ATTACHMENTS} files.`);
      continue;
    }
    const limit = isPicture(file.type) ? MAX_IMAGE_BYTES : MAX_TEXT_BYTES;
    if (file.size > limit) {
      refused.push(`${name} is ${megabytes(file.size)}; the limit is ${megabytes(limit)}.`);
      continue;
    }
    accepted.push(file);
  }
  return { accepted, refused };
}
