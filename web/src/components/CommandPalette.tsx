import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { api } from '../api/client';
import type { Project } from '../api/types';
import { navigate, projectPath } from '../router';
import { SearchIcon } from './Icons';

type Item = { id: string; label: string; hint: string; path: string };

const PAGES: Item[] = [
  { id: 'page-projects', label: 'Projects', hint: 'Page', path: '/projects' },
  { id: 'page-agents', label: 'Agents', hint: 'Page', path: '/agents' },
  { id: 'page-brain', label: 'Brain', hint: 'Page', path: '/brain' },
];

/** Prefix matches first, then word-start matches, then anywhere; stable inside each group. */
function rank(items: Item[], query: string): Item[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return items;
  const scored = items
    .map((item, index) => {
      const label = item.label.toLowerCase();
      const at = label.indexOf(needle);
      const wordStart = at > 0 && /[\s/_-]/.test(label[at - 1] ?? '');
      const score = at === 0 ? 0 : wordStart ? 1 : at > 0 ? 2 : -1;
      return { item, index, score };
    })
    .filter((entry) => entry.score >= 0);
  scored.sort((a, b) => a.score - b.score || a.index - b.index);
  return scored.map((entry) => entry.item);
}

/** Ctrl/Cmd+K opens a native modal dialog to jump to a page or a project. The dialog gives the
 * focus containment, Esc and focus return; the input is a combobox over a listbox. */
export function CommandPalette({ trigger }: { trigger: (open: () => void) => React.ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const [projects, setProjects] = useState<Project[]>([]);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);

  function open() {
    const element = dialog.current;
    if (!element || element.open) return;
    setQuery('');
    setActive(0);
    element.showModal();
    // The project list is fetched when the palette opens, so it is never stale.
    api
      .listProjects()
      .then((response) => setProjects(response.items))
      .catch(() => setProjects([]));
  }

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        open();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const items = useMemo(
    () =>
      rank(
        [
          ...PAGES,
          ...projects.map((project) => ({
            id: `project-${project.id}`,
            label: project.name,
            hint: 'Project',
            path: projectPath(project.id),
          })),
        ],
        query,
      ),
    [projects, query],
  );

  function go(item: Item | undefined) {
    if (!item) return;
    dialog.current?.close();
    navigate(item.path);
  }

  function onInputKey(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (items.length === 0) return;
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const next = (active + step + items.length) % items.length;
      setActive(next);
      document.getElementById(`${listId}-${next}`)?.scrollIntoView({ block: 'nearest' });
    } else if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
      event.preventDefault();
      go(items[active]);
    }
  }

  return (
    <>
      {trigger(open)}
      <dialog
        ref={dialog}
        className="k-palette"
        aria-label="Search projects and pages"
        // Click outside closes it where supported; Esc works everywhere.
        {...({ closedby: 'any' } as Record<string, string>)}
      >
        <div className="k-palette__field">
          <SearchIcon size={16} />
          <input
            ref={input}
            autoFocus
            type="text"
            role="combobox"
            aria-expanded
            aria-controls={listId}
            aria-activedescendant={items.length ? `${listId}-${active}` : undefined}
            aria-label="Search"
            placeholder="Search projects and pages"
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActive(0);
            }}
            onKeyDown={onInputKey}
          />
        </div>
        <ul id={listId} role="listbox" className="k-palette__list" aria-label="Results">
          {items.map((item, index) => (
            <li
              key={item.id}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={index === active}
              className="k-palette__item"
              onMouseMove={() => setActive(index)}
              onClick={() => go(item)}
            >
              <span>{item.label}</span>
              <span className="k-palette__hint">{item.hint}</span>
            </li>
          ))}
          {items.length === 0 && <li className="k-palette__empty">Nothing matches “{query}”.</li>}
        </ul>
      </dialog>
    </>
  );
}
