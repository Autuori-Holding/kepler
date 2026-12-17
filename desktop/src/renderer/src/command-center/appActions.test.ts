import { expect, test } from 'vitest';
import { describeAction, needsConfirmation, readAction, splitActions } from './appActions';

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

test('a drawing keeps the shapes it knows and says what will be drawn', () => {
    const action = readAction(JSON.stringify({ do: 'draw', project: 'shop', shapes: [{ kind: 'box', text: 'API', x: 0 }, { kind: 'script', text: 'no' }, { kind: 'arrow', from: 'a', to: 'b' }] }));
    expect(action).toMatchObject({ do: 'draw', project: 'shop', shapes: [{ kind: 'box', text: 'API', x: 0 }, { kind: 'arrow', from: 'a', to: 'b' }] });
    expect(describeAction(action!)).toBe('Draw on the whiteboard of shop, 2 shapes: API');
    expect(readAction(JSON.stringify({ do: 'draw', project: 'shop', shapes: [] }))).toBeNull();
});
test('only a human-first automation asks the owner for a click', () => {
  const normal = readAction('{"do":"add_automation","project":"shop","name":"Sweep","prompt":"look"}');
  expect(normal).toMatchObject({ do: 'add_automation', project: 'shop', name: 'Sweep', prompt: 'look' });
  expect(needsConfirmation(normal!)).toBe(false);
  const human = readAction('{"do":"add_automation","project":"shop","name":"Sweep","prompt":"look","human_first":true}');
  expect(human).toMatchObject({ do: 'add_automation', human_first: true });
  expect(needsConfirmation(human!)).toBe(true);
  expect(needsConfirmation(readAction('{"do":"draw","project":"shop","shapes":[{"kind":"box","text":"A"}]}')!)).toBe(false);
  expect(describeAction(normal!)).toContain('runs through the Orchestrator');
  expect(describeAction(human!)).toContain('human-first');
});
