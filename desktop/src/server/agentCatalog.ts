// Reads agent files (markdown with a `name` and a `description` header) and proposes a team.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type { CatalogAgent } from '../shared/agentCatalog';

/** The control plane refuses longer instructions. */
const MAX_CHARS = 40_000;
/** Folders of a collection that hold documentation or tooling, not agents. */
const SKIPPED = new Set(['node_modules', 'scripts', 'examples', 'integrations', 'research', 'strategy']);

export interface CatalogSource {
  label: string;
  dir: string;
}

const isDirectory = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

/** `KEPLER_AGENT_SOURCES` (`label=folder`, colon separated) or the two default places. */
export function catalogSources(env = process.env.KEPLER_AGENT_SOURCES, home = homedir()): CatalogSource[] {
  if (env?.trim()) {
    return env.split(':').flatMap((item) => {
      const [label, dir] = item.includes('=') ? item.split('=', 2) : [basename(item), item];
      return dir ? [{ label: label!, dir }] : [];
    });
  }
  const downloaded = join(home, '.kepler', 'agent-sources');
  const collections = isDirectory(downloaded)
    ? readdirSync(downloaded)
        .filter((name) => isDirectory(join(downloaded, name)))
        .map((name) => ({ label: name, dir: join(downloaded, name) }))
    : [];
  return [{ label: 'Yours', dir: join(home, '.agents', 'agents') }, ...collections];
}

const slugPart = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

/** The header values needed, including a folded `>` or `|` block. */
export function parseHeader(text: string): { name: string; description: string; body: string } | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!match) return null;
  const lines = match[1]!.split(/\r?\n/);
  const value = (key: string): string => {
    const at = lines.findIndex((line) => line.startsWith(`${key}:`));
    if (at < 0) return '';
    let raw = lines[at]!.slice(key.length + 1).trim();
    if (raw === '' || /^[>|][+-]?$/.test(raw)) {
      const block: string[] = [];
      for (const line of lines.slice(at + 1)) {
        if (!/^\s/.test(line)) break;
        block.push(line.trim());
      }
      raw = block.join(' ').trim();
    }
    return raw.replace(/^["']|["']$/g, '').trim();
  };
  const name = value('name');
  const description = value('description');
  if (!description) return null;
  return { name, description, body: text.slice(match[0].length).trim() };
}

function files(dir: string, depth: number): Array<{ path: string; folder: string }> {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    const path = join(dir, entry.name);
    // Symlinks are skipped: a downloaded collection must not reach outside its own folder.
    if (entry.isDirectory() && depth > 0 && !entry.name.startsWith('.') && !SKIPPED.has(entry.name)) {
      return files(path, depth - 1).map((file) => ({ path: file.path, folder: file.folder || entry.name }));
    }
    return entry.isFile() && entry.name.endsWith('.md') ? [{ path, folder: '' }] : [];
  });
}

export function scanCatalog(sources: CatalogSource[]): CatalogAgent[] {
  const byId = new Map<string, CatalogAgent>();
  for (const source of sources) {
    for (const file of files(source.dir, 2)) {
      let text: string;
      try {
        if (statSync(file.path).size > MAX_CHARS * 4) continue;
        text = readFileSync(file.path, 'utf8');
      } catch {
        continue;
      }
      const header = parseHeader(text);
      if (!header || header.body.length === 0 || header.body.length > MAX_CHARS) continue;
      const id = `catalog-${slugPart(source.label)}-${slugPart(basename(file.path, '.md'))}`.slice(0, 120);
      if (!byId.has(id)) {
        byId.set(id, {
          id,
          // Some libraries name an agent by its file only.
          name: header.name || basename(file.path, '.md'),
          description: header.description,
          source: source.label,
          division: file.folder || 'general',
          size: header.body.length,
          instructions: header.body,
        });
      }
    }
  }
  return [...byId.values()];
}

