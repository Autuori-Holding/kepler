// Ctrl+O: type part of a name, open it, or create it.
import { useState, type ReactElement } from 'react';
import type { BrainNoteRecord } from '../../../../../shared/brainNotes';
import { noteName } from '../../brainGraph';

interface Props {
  notes: BrainNoteRecord[];
  vaultLabel: (note: BrainNoteRecord) => string;
  onOpen: (id: string) => void;
  onCreate: (title: string) => void;
  onClose: () => void;
}

export function Switcher({ notes, vaultLabel, onOpen, onCreate, onClose }: Props): ReactElement {
  const [text, setText] = useState('');
  const [at, setAt] = useState(0);
  const needle = text.trim().toLowerCase();
  const found = notes.filter((note) => note.title.toLowerCase().includes(needle)).slice(0, 12);
  const exact = found.some((note) => noteName(note.title).toLowerCase() === needle);
  const count = found.length + (needle && !exact ? 1 : 0);
  const take = (index: number): void => {
    const note = found[index];
    if (note) onOpen(note.id);
    else if (needle) onCreate(text.trim());
    onClose();
  };
  return (
    <div className="kp-switch" role="dialog" aria-label="Open a note" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div>
        <input
          autoFocus
          aria-label="Find or create a note"
          placeholder="Find or create a note"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setAt(0);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') onClose();
            else if (e.key === 'Enter') take(at);
            else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && count) {
              e.preventDefault();
              setAt((at + (e.key === 'ArrowDown' ? 1 : count - 1)) % count);
            }
          }}
        />
        <ul role="listbox">
          {found.map((note, i) => (
            <li key={note.id} role="option" aria-selected={i === at}>
              <button type="button" onClick={() => take(i)}>
                {note.title} <small>{vaultLabel(note)}</small>
              </button>
            </li>
          ))}
          {needle && !exact && (
            <li role="option" aria-selected={at === found.length}>
              <button type="button" onClick={() => take(found.length)}>
                Create “{text.trim()}”
              </button>
            </li>
          )}
        </ul>
      </div>
    </div>
  );
}
