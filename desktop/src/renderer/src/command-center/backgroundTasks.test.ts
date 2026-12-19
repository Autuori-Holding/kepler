import { describe, expect, it } from 'vitest';
import { backgroundTaskStatus } from './backgroundTasks';

describe('background tasks', () => {
  it('leaves a card nobody has started out of the list', () => {
    expect(backgroundTaskStatus('todo')).toBeNull();
    expect(backgroundTaskStatus('backlog')).toBeNull();
  });

  it('shows cards that are being worked, stuck or finished', () => {
    expect(backgroundTaskStatus('in_progress')).toBe('running');
    expect(backgroundTaskStatus('in_review')).toBe('running');
    expect(backgroundTaskStatus('blocked')).toBe('failed');
    expect(backgroundTaskStatus('done')).toBe('done');
  });
});
