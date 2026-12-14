import { expect, it } from 'vitest';
import { splitChoices } from './choices';

it('turns CHOICE lines into options and leaves quoted code alone', () => {
  expect(splitChoices('Which one?\n- CHOICE: the `API`\nCHOICE: the screen\n')).toEqual({
    body: 'Which one?',
    choices: ['the API', 'the screen'],
  });
  expect(splitChoices('```\nCHOICE: not this\n```')).toEqual({ body: '```\nCHOICE: not this\n```', choices: [] });
});
