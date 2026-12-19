import { describe, expect, it } from 'vitest';
import { composerProjectId } from './composerProject';

describe('the composer project', () => {
  it('takes the first one that is set', () => {
    expect(composerProjectId([undefined, '', 'b', 'c'])).toBe('b');
  });

  it('falls back to the focused project instead of showing "No project"', () => {
    expect(composerProjectId([undefined, undefined, '', undefined, 'focused', 'first'])).toBe('focused');
  });

  it('is empty only when there is no project at all', () => {
    expect(composerProjectId([undefined, null, ''])).toBe('');
  });
});
