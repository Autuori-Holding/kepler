import { describe, expect, it } from 'vitest';
import { errorMessage } from './apiClient';

describe('errorMessage', () => {
  it('reads the code and message shape the sign-in route answers with', () => {
    expect(errorMessage({ code: 'unauthorized', message: 'Invalid credentials' })).toBe('Invalid credentials');
  });

  it('keeps reading the older error string and the nested billing shape', () => {
    expect(errorMessage({ error: 'not found' })).toBe('not found');
    expect(errorMessage({ error: { message: 'card declined' } })).toBe('card declined');
  });

  it('gives nothing for a body that carries no text, so the caller falls back to the status', () => {
    expect(errorMessage(null)).toBeNull();
    expect(errorMessage('plain')).toBeNull();
    expect(errorMessage({ error: '  ', message: '' })).toBeNull();
    expect(errorMessage({ ok: false })).toBeNull();
  });
});
