import { describe, expect, it } from 'vitest';
import { resolveTarget, SIGNATURE, signedBlocks, targetLabel, type SlackTarget } from './slackSend';

const list: SlackTarget[] = [
  { kind: 'channel', id: 'C1', name: 'team-operations' },
  { kind: 'channel', id: 'C2', name: 'launch', private: true },
  { kind: 'channel', id: 'C3', name: 'launch-planning' },
  { kind: 'person', id: 'U2', name: 'ana', real: 'Ana Ruiz' },
  { kind: 'person', id: 'U3', name: 'sam.lee', real: 'Sam Lee' },
  { kind: 'person', id: 'U4', name: 'sam.park', real: 'Sam Park' },
  { kind: 'person', id: 'U5', name: 'launch', real: 'Launch Bot Owner' },
];
const to = (q: string) => resolveTarget(list, q);

describe('resolveTarget', () => {
  it('finds a channel by #name or plain name, without case', () => {
    expect(to('#team-operations')).toEqual({ ok: true, target: list[0] });
    expect(to('Team-Operations')).toEqual({ ok: true, target: list[0] });
  });

  it('finds a person by Slack name, full name, @name or a first name only one person has', () => {
    expect(to('@ana')).toMatchObject({ ok: true, target: { id: 'U2' } });
    expect(to('Ana Ruiz')).toMatchObject({ ok: true, target: { id: 'U2' } });
    expect(to('ana')).toMatchObject({ ok: true, target: { id: 'U2' } });
  });

  it('asks which when a name matches more than one, and # or @ settles a clash', () => {
    expect(to('sam')).toEqual({ ok: false, error: '“sam” matches 2 in Slack: Sam Lee (sam.lee), Sam Park (sam.park). Ask which one' });
    expect(to('launch')).toMatchObject({ ok: false });
    expect(to('#launch')).toMatchObject({ ok: true, target: { id: 'C2' } });
    expect(to('@launch')).toMatchObject({ ok: true, target: { id: 'U5' } });
  });

  it('never guesses a partial name, and names what is close', () => {
    expect(to('#operations')).toEqual({ ok: false, error: 'No channel called “#operations” that you can send to in Slack. Close: #team-operations' });
    expect(to('nobody')).toEqual({ ok: false, error: 'No channel or person called “nobody” that you can send to in Slack' });
    expect(to('  ')).toMatchObject({ ok: false });
  });

  it('takes an id from the list, and only from the list', () => {
    expect(to('C3')).toMatchObject({ ok: true, target: { name: 'launch-planning' } });
    expect(to('C99')).toMatchObject({ ok: false });
  });

  it('takes a channel tagged in a composer by its id, even when its name in the tag is stale or names someone else', () => {
    expect(to('<#C2|launch>')).toEqual({ ok: true, target: list[1] });
    expect(to('<#C3|old-name>')).toEqual({ ok: true, target: list[2] });
    expect(to('<#C3>')).toEqual({ ok: true, target: list[2] });
    expect(to('<#C99|launch>')).toMatchObject({ ok: false, error: expect.stringContaining("isn't one you're in") });
  });
});

describe('the Slack message', () => {
  it('is the text in a section, with Sent using Kepler in a context block under it', () => {
    expect(signedBlocks('Ship it *today*')).toEqual([{ type: 'section', text: { type: 'mrkdwn', text: 'Ship it *today*' } }, { type: 'context', elements: [{ type: 'mrkdwn', text: SIGNATURE }] }]);
    expect(SIGNATURE).toBe('Sent using *kepler*');
    expect(targetLabel({ kind: 'channel', name: 'launch' })).toBe('#launch');
    expect(targetLabel({ kind: 'person', name: 'Ana Ruiz' })).toBe('Ana Ruiz');
  });
});
