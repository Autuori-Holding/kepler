// A note that is read and written in the same place: each block shows formatted until it is
// clicked, then shows its source. Typing [[ offers the notes to link.
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactElement } from 'react';
import { MarkdownView } from '../../MarkdownView';
import { joinBlocks, linkify, splitBlocks } from '../../vaultModel';

interface FieldProps {
  value: string;
  names: string[];
  label: string;
  onChange: (value: string) => void;
  onBlur: () => void;
  onKey: (e: KeyboardEvent<HTMLTextAreaElement>) => void;
}

function Field({ value, names, label, onChange, onBlur, onKey }: FieldProps): ReactElement {
  const area = useRef<HTMLTextAreaElement>(null);
  const [asked, setAsked] = useState<{ from: number; text: string } | null>(null);
  const [at, setAt] = useState(0);
  const offered = asked ? names.filter((name) => name.toLowerCase().includes(asked.text.toLowerCase())).slice(0, 8) : [];

  useLayoutEffect(() => {
    const el = area.current!;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [value]);

  const look = (text: string, caret: number): void => {
    const open = /\[\[([^\]\n]*)$/.exec(text.slice(0, caret));
    setAsked(open ? { from: caret - open[1]!.length, text: open[1]! } : null);
    setAt(0);
  };
  const take = (name: string): void => {
    const el = area.current!;
    const rest = value.slice(el.selectionStart).replace(/^\]\]/, '');
    onChange(`${value.slice(0, asked!.from)}${name}]]${rest}`);
    const caret = asked!.from + name.length + 2;
    requestAnimationFrame(() => el.setSelectionRange(caret, caret));
    setAsked(null);
  };

  return (
    <div className="kp-note-field">
      <textarea
        ref={area}
        autoFocus
        rows={1}
        aria-label={label}
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
          look(e.target.value, e.target.selectionStart);
        }}
        onBlur={onBlur}
        onKeyDown={(e) => {
          if (offered.length) {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              setAt((at + (e.key === 'ArrowDown' ? 1 : offered.length - 1)) % offered.length);
              return;
            }
            if (e.key === 'Enter' || e.key === 'Tab') {
              e.preventDefault();
              take(offered[at]!);
              return;
            }
            if (e.key === 'Escape') return setAsked(null);
          }
          onKey(e);
        }}
      />
      {offered.length > 0 && (
        <ul className="kp-note-offers" role="listbox" aria-label="Notes to link">
          {offered.map((name, i) => (
            <li key={name} role="option" aria-selected={i === at}>
              <button
                type="button"
                onMouseDown={(e) => {
                  e.preventDefault();
                  take(name);
                }}
              >
                {name}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

interface Props {
  content: string;
  /** Note names offered after [[. */
  names: string[];
  source: boolean;
  onSave: (content: string) => void;
}

export function NoteEditor({ content, names, source, onSave }: Props): ReactElement {
  const [blocks, setBlocks] = useState(() => splitBlocks(content));
  const [whole, setWhole] = useState<string | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  const kept = useRef(content);
  const latest = useRef(blocks);
  latest.current = blocks;

  // What arrives from outside replaces the page, unless a block is being written.
  useLayoutEffect(() => {
    if (content === kept.current) return;
    kept.current = content;
    if (open === null && whole === null) setBlocks(splitBlocks(content));
  }, [content, open, whole]);

  const save = (next: string): void => {
    if (next === kept.current) return;
    kept.current = next;
    onSave(next);
  };

  if (source) {
    return (
      <Field
        label="Note source"
        names={names}
        value={whole ?? joinBlocks(blocks)}
        onChange={setWhole}
        onKey={() => {}}
        onBlur={() => {
          if (whole === null) return;
          setBlocks(splitBlocks(whole));
          save(whole);
          setWhole(null);
        }}
      />
    );
  }

  const close = (): void => {
    const next = latest.current.filter((block) => block.trim());
    setBlocks(next);
    setOpen(null);
    save(joinBlocks(next));
  };
  const write = (index: number, text: string): void => {
    // A blank line at the end of a block starts the next one.
    if (text.endsWith('\n\n') && (text.match(/```/g)?.length ?? 0) % 2 === 0) {
      const next = [...blocks.slice(0, index), text.trimEnd(), '', ...blocks.slice(index + 1)];
      setBlocks(next);
      setOpen(index + 1);
      save(joinBlocks(next));
      return;
    }
    setBlocks(blocks.map((block, i) => (i === index ? text : block)));
  };
  const keys = (index: number) => (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget;
    if (e.key === 'Escape') return close();
    if (e.key === 'ArrowUp' && el.selectionStart === 0 && index > 0) {
      e.preventDefault();
      setOpen(index - 1);
    } else if (e.key === 'ArrowDown' && el.selectionStart === el.value.length && index < blocks.length - 1) {
      e.preventDefault();
      setOpen(index + 1);
    } else if (e.key === 'Backspace' && !el.value && blocks.length > 1) {
      e.preventDefault();
      setBlocks(blocks.filter((_, i) => i !== index));
      setOpen(Math.max(0, index - 1));
    }
  };
  const add = (): void => {
    setBlocks([...blocks, '']);
    setOpen(blocks.length);
  };

  return (
    <div className="kp-note-blocks">
      {blocks.map((block, i) =>
        open === i ? (
          <Field key={i} label="Block" names={names} value={block} onChange={(text) => write(i, text)} onKey={keys(i)} onBlur={close} />
        ) : (
          <div
            key={i}
            className="kp-note-block"
            data-block={i}
            tabIndex={0}
            onClick={(e) => !(e.target as HTMLElement).closest('a, button') && !window.getSelection()?.toString() && setOpen(i)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && e.target === e.currentTarget) {
                e.preventDefault();
                setOpen(i);
              }
            }}
          >
            <MarkdownView markdown={linkify(block)} />
          </div>
        ),
      )}
      <button type="button" className="kp-note-more" onClick={add}>
        {blocks.length ? 'Write more' : 'Write here'}
      </button>
    </div>
  );
}
