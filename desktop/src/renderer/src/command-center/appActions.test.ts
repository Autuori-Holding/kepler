import { expect, test } from 'vitest';
import { describeAction, readAction, splitActions } from './appActions';

test('action lines leave the answer and fenced or unknown ones stay text', () => {
  const answer = [
    'I will set it up.',
    'ACTION: {"do":"create_project","name":"shop","agents":["Frontend Engineering"]}',
    'ACTION: {"do":"delete_project","project":"shop"}',
    '```',
    'ACTION: {"do":"set_team","project":"shop","agents":["QA"]}',
    '```',
  ].join('\n');

  const { body, actions } = splitActions(answer);

  expect(actions).toEqual([{ do: 'create_project', name: 'shop', agents: ['Frontend Engineering'] }]);
  expect(body).toContain('delete_project');
  expect(body).toContain('set_team');
  expect(body).not.toContain('create_project');
});

test('an incomplete action is not offered and a bad schedule is dropped', () => {
  expect(readAction('{"do":"create_project","name":"shop","agents":[]}')).toBeNull();
  expect(readAction('not json')).toBeNull();
  const routine = readAction('{"do":"add_automation","project":"shop","name":"Sweep","prompt":"look","daily":"25:00","every_minutes":1}');
  expect(describeAction(routine!)).toContain('when you press Run');
});
