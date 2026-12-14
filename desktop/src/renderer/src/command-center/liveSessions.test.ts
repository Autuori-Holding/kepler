import { expect, test } from 'vitest';
import type { HerdrSession } from '../../../shared/commandCenter';
import { liveSessions, sessionLabel, sessionText } from './liveSessions';

const session = (id: string, state: HerdrSession['state'], text: string[] = []): HerdrSession =>
  ({ id, state, terminalBuffer: text.map((t) => ({ timestamp: '', stream: 'stdout', text: t })) }) as unknown as HerdrSession;

test('sessions waiting for an answer come first and stopped ones are left out', () => {
  const rows = liveSessions([session('a', 'idle'), session('b', 'stopped'), session('c', 'running'), session('d', 'awaiting_input')]);

  expect(rows.map((s) => s.id)).toEqual(['d', 'c', 'a']);
  expect(sessionLabel('awaiting_input')).toBe('Waiting for you');
});

test('the output is plain text and keeps only the end', () => {
  const esc = String.fromCharCode(27);

  expect(sessionText(session('a', 'running', ['one', `${esc}[32mtwo${esc}[0m`, 'three']), 2)).toBe('two\nthree');
});
