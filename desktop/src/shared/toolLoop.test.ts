import { describe, expect, it } from 'vitest';
import { callKey, RepeatGuard } from './toolLoop';

describe('repeated tool-call guard', () => {
  it('keys a call by name and arguments regardless of key order', () => {
    expect(callKey('web_search', { query: 'x', limit: 3, opts: { a: 1, b: 2 } })).toBe(callKey('web_search', { opts: { b: 2, a: 1 }, limit: 3, query: 'x' }));
    expect(callKey('web_search', { query: 'x' })).not.toBe(callKey('web_search', { query: 'y' }));
    expect(callKey('web_search', { query: 'x' })).not.toBe(callKey('web_fetch', { query: 'x' }));
  });

  it('trips on the third identical call with the same result, then skips further calls', async () => {
    const guard = new RepeatGuard();
    const result = await guard.run('web_search', { query: 'same' }, async () => 'one result');
    expect(result).toBe('one result');
    expect((await guard.run('web_search', { query: 'same' }, async () => 'one result')).startsWith('one result')).toBe(true);
    const third = await guard.run('web_search', { query: 'same' }, async () => 'one result');
    expect(guard.stopped).toBe(true);
    expect(third).toContain('Stop repeating it');
    let ran = false;
    await guard.run('web_search', { query: 'same' }, async () => ((ran = true), 'one result'));
    expect(ran).toBe(false);
  });

  it('resets the count when a changed result shows progress, and clears everything after a successful write', () => {
    const guard = new RepeatGuard();
    guard.record('web_search', { query: 'same' }, 'old');
    guard.record('web_search', { query: 'same' }, 'old');
    expect(guard.stopped).toBe(false);
    expect(guard.record('web_search', { query: 'same' }, 'new')).toEqual({ count: 1, loop: false });
    guard.record('web_search', { query: 'same' }, 'new');
    expect(guard.record('web_search', { query: 'same' }, 'new').loop).toBe(true);
    expect(guard.stopped).toBe(true);
    guard.clear();
    expect(guard.stopped).toBe(false);
    expect(guard.record('web_search', { query: 'same' }, 'new')).toEqual({ count: 1, loop: false });
  });
});
