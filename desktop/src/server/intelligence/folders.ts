import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';

export interface FolderList {
  path: string;
  /** Null at the home folder: the picker does not go above it. */
  parent: string | null;
  folders: Array<{ name: string; path: string; git: boolean }>;
}

const SHOWN = 500;

/** The folders inside `requested`, for the picker. Only the home folder and what it holds; links are followed first. */
export function listFolders(requested: string, root: string = homedir()): FolderList | null {
  try {
    const home = realpathSync(root);
    const path = realpathSync(resolve(home, requested || home));
    if (path !== home && !path.startsWith(home + sep)) return null;
    const folders = readdirSync(path, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
      .map((entry) => ({ name: entry.name, path: join(path, entry.name), git: existsSync(join(path, entry.name, '.git')) }))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, SHOWN);
    return { path, parent: path === home ? null : dirname(path), folders };
  } catch {
    return null;
  }
}
