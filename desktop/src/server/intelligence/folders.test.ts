import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { listFolders } from './folders';

let base = '';
let home = '';
beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'kepler-folders-'));
  home = join(base, 'home');
  for (const dir of ['home/shop/.git', 'home/notes', 'home/.ssh', 'outside']) mkdirSync(join(base, dir), { recursive: true });
  writeFileSync(join(home, 'file.txt'), 'x');
  symlinkSync(join(base, 'outside'), join(home, 'notes', 'way-out'));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

test('lists the visible folders of the home, marking repositories', () => {
  const list = listFolders('', home);
  expect(list?.parent).toBeNull();
  expect(list?.folders.map((f) => [f.name, f.git])).toEqual([['notes', false], ['shop', true]]);
});

test('never leaves the home, by path or through a link', () => {
  expect(listFolders('..', home)).toBeNull();
  expect(listFolders('/etc', home)).toBeNull();
  expect(listFolders(join(home, 'notes', 'way-out'), home)).toBeNull();
  expect(listFolders(join(home, 'shop'), home)?.parent).toBe(listFolders('', home)?.path);
});
