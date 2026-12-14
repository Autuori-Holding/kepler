import { expect, test } from 'vitest';
import type { AgentSkill, TeamAssignableAgent } from '../../../shared/commandCenter';
import type { InstalledPlugin } from '../../../shared/storeCatalog';
import { composeInstructions, copyName, copySlug, installedAgents, readCopy, shownName } from './loadout';

const base = { id: 'a1', name: 'Backend', slug: 'v02-backend', system_prompt: '', enabled: true } as TeamAssignableAgent;
const skills = [{ slug: 'sql', name: 'SQL', markdownBody: 'Never build a query by concatenation.' }, { slug: 'other', name: 'Other', markdownBody: 'Unwanted text.' }] as AgentSkill[];
const plugins = [{ id: 'p1', name: 'Chrome DevTools', description: 'Inspect pages.' }] as InstalledPlugin[];

test('what is ticked is the text the model receives', () => {
  const text = composeInstructions(base, 'proj-1', { skills: ['sql'], plugins: ['p1'] }, skills, plugins, 'Writes services.');

  expect(text).toContain('You are Backend. Writes services.');
  expect(text).toContain('Never build a query by concatenation.');
  expect(text).toContain('Chrome DevTools: Inspect pages.');
  expect(text).not.toContain('Unwanted text.');
  expect(readCopy({ system_prompt: text })).toEqual({ base: 'a1', project: 'proj-1', skills: ['sql'], plugins: ['p1'] });
});

test('a project copy is not offered again and has its own slug per project', () => {
  const copy = { ...base, id: 'c1', system_prompt: composeInstructions(base, 'proj-1', { skills: ['sql'], plugins: [] }, skills, []) };

  expect(installedAgents([base, copy]).map((a) => a.id)).toEqual(['a1']);
  expect(copySlug(base, 'proj-1')).toMatch(/^catalog-v02-backend-p-[a-z0-9-]+$/);
  expect(copySlug(base, 'proj-1')).not.toBe(copySlug(base, 'proj-2'));
  expect(copyName(base, 'shop')).not.toBe(base.name);
  expect(shownName({ ...copy, name: copyName(base, 'shop') }, [base])).toBe('Backend');
});

test('too many skills are refused before anything is saved', () => {
  const huge = [{ slug: 'big', name: 'Big', markdownBody: 'x'.repeat(41_000) }] as AgentSkill[];

  expect(() => composeInstructions(base, 'p', { skills: ['big'], plugins: [] }, huge, [])).toThrow(/too long/);
});
