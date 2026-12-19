// Turns a folder of Markdown files, such as an Obsidian vault, into notes for the Brain.
// Pure on purpose: the screen picks the files and creates the notes, this decides which ones and under what name.

export interface PickedFile {
  /** Path relative to the picked folder's parent, as `webkitRelativePath` gives it: `Vault/area/Note.md`. */
  path: string;
  text: string;
}

export interface PlannedNote {
  title: string;
  content: string;
}

export interface ImportPlan {
  notes: PlannedNote[];
  /** Not Markdown, hidden (`.obsidian`, `.git`), too long a name, too big, or already in the vault. */
  skipped: { notMarkdown: number; hidden: number; tooLarge: number; badName: number; existing: number };
}

export const MAX_TITLE = 200;
export const MAX_CONTENT = 200_000;
export const MAX_FILES = 3000;

/**
 * The name a note gets. Obsidian writes links from the vault root (`[[Ideas/First]]`), so the picked folder's own
 * name is dropped by default and those links keep working. `keepRoot` keeps it as a top folder, for two vaults
 * going into the same place.
 */
export function noteTitle(path: string, keepRoot = false): string {
  const parts = path
    .replace(/\\/g, '/')
    .replace(/\.md$/i, '')
    .split('/')
    .map((part) => part.trim())
    .filter(Boolean);
  return (keepRoot ? parts : parts.slice(1)).join('/');
}

export function planImport(files: PickedFile[], existingTitles: ReadonlySet<string>, keepRoot = false): ImportPlan {
  const skipped = { notMarkdown: 0, hidden: 0, tooLarge: 0, badName: 0, existing: 0 };
  const notes: PlannedNote[] = [];
  const seen = new Set<string>();
  for (const file of files.slice(0, MAX_FILES)) {
    const parts = file.path.replace(/\\/g, '/').split('/');
    if (parts.some((part) => part.startsWith('.'))) {
      skipped.hidden += 1;
      continue;
    }
    if (!/\.md$/i.test(file.path)) {
      skipped.notMarkdown += 1;
      continue;
    }
    const title = noteTitle(file.path, keepRoot);
    if (!title || title.length > MAX_TITLE) {
      skipped.badName += 1;
      continue;
    }
    if (file.text.length > MAX_CONTENT) {
      skipped.tooLarge += 1;
      continue;
    }
    if (existingTitles.has(title) || seen.has(title)) {
      skipped.existing += 1;
      continue;
    }
    seen.add(title);
    notes.push({ title, content: file.text });
  }
  return { notes, skipped };
}

export function importSummary(done: number, plan: ImportPlan, failed: number): string {
  const s = plan.skipped;
  const left = [
    s.existing && `${s.existing} already there`,
    s.hidden && `${s.hidden} hidden`,
    s.notMarkdown && `${s.notMarkdown} not Markdown`,
    s.tooLarge && `${s.tooLarge} too large`,
    s.badName && `${s.badName} with a name too long`,
    failed && `${failed} failed`,
  ].filter(Boolean);
  return `Imported ${done} ${done === 1 ? 'note' : 'notes'}${left.length ? `, skipped ${left.join(', ')}` : ''}.`;
}
