// How each element of a whiteboard looks on the canvas, and how it is edited in place.
import { createContext, useContext, useState, type KeyboardEvent, type ReactElement } from 'react';
import { Handle, NodeResizer, Position, type Node, type NodeProps } from '@xyflow/react';
import { MessageCircle, Minus, Plus } from 'lucide-react';
import type { BoardElement } from '../boardModel';

export type BoardNode = Node<{ el: BoardElement }>;

export interface Editing {
  id: string;
  start: (id: string) => void;
  change: (id: string, patch: Partial<BoardElement>) => void;
  resize: (id: string, box: { x: number; y: number; width: number; height: number }) => void;
  remember: () => void;
  replies: (commentId: string) => BoardElement[];
  reply: (commentId: string, text: string) => void;
  resolve: (commentId: string) => void;
}
export const EditingContext = createContext<Editing>({
  id: '',
  start: () => {},
  change: () => {},
  resize: () => {},
  remember: () => {},
  replies: () => [],
  reply: () => {},
  resolve: () => {},
});

const SIDES = [Position.Top, Position.Right, Position.Bottom, Position.Left];

function Words({ el }: { el: BoardElement }): ReactElement {
  const editing = useContext(EditingContext);
  if (editing.id !== el.id) return <span className="kp-wb-words">{el.text}</span>;
  return (
    <textarea
      className="kp-wb-input nodrag nowheel"
      autoFocus
      aria-label="Text"
      maxLength={2000}
      value={el.text}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => editing.change(el.id, { text: e.target.value })}
      onBlur={() => editing.start('')}
      onKeyDown={(e) => e.key === 'Escape' && editing.start('')}
    />
  );
}

function Table({ el, selected }: { el: BoardElement; selected: boolean }): ReactElement {
  const editing = useContext(EditingContext);
  const rows = el.rows ?? [];
  const open = editing.id === el.id;
  const set = (next: string[][]): void => {
    editing.remember();
    editing.change(el.id, { rows: next });
  };
  const columns = rows[0]?.length ?? 0;
  return (
    <>
      <table
        className={open ? 'nodrag nowheel' : ''}
        onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && editing.start('')}
        onKeyDown={(e) => e.key === 'Escape' && editing.start('')}
      >
        <tbody>
          {rows.map((row, r) => (
            <tr key={r}>
              {row.map((cell, c) => (
                <td key={c}>
                  {open ? (
                    <input
                      autoFocus={r === 0 && c === 0}
                      aria-label={`Row ${r + 1}, column ${c + 1}`}
                      maxLength={500}
                      value={cell}
                      onChange={(e) => editing.change(el.id, { rows: rows.map((line, i) => (i === r ? line.map((v, j) => (j === c ? e.target.value : v)) : line)) })}
                    />
                  ) : (
                    cell
                  )}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {selected && (
        <div className="kp-wb-grow nodrag">
          <span>Rows</span>
          <button type="button" aria-label="Remove a row" disabled={rows.length < 2} onClick={() => set(rows.slice(0, -1))}>
            <Minus size={12} aria-hidden="true" />
          </button>
          <button type="button" aria-label="Add a row" disabled={rows.length > 49} onClick={() => set([...rows, Array(columns).fill('')])}>
            <Plus size={12} aria-hidden="true" />
          </button>
          <span>Columns</span>
          <button type="button" aria-label="Remove a column" disabled={columns < 2} onClick={() => set(rows.map((row) => row.slice(0, -1)))}>
            <Minus size={12} aria-hidden="true" />
          </button>
          <button type="button" aria-label="Add a column" disabled={columns > 19} onClick={() => set(rows.map((row) => [...row, '']))}>
            <Plus size={12} aria-hidden="true" />
          </button>
        </div>
      )}
    </>
  );
}

/** Enter sends, Shift+Enter breaks the line. */
const sends = (e: KeyboardEvent): boolean => e.key === 'Enter' && !e.shiftKey;

function Comment({ el, selected }: { el: BoardElement; selected: boolean }): ReactElement {
  const editing = useContext(EditingContext);
  const [draft, setDraft] = useState('');
  const replies = editing.replies(el.id);
  const writing = editing.id === el.id;
  return (
    <>
      <span className="kp-wb-pin" title={el.text || 'New comment'}>
        <MessageCircle size={16} aria-hidden="true" />
        {replies.length > 0 && <b>{replies.length + 1}</b>}
      </span>
      {(selected || writing) && (
        <div className="kp-wb-thread nodrag nowheel" role="group" aria-label="Comment">
          {writing ? (
            <textarea
              autoFocus
              className="cc-textarea"
              aria-label="Comment"
              placeholder="Write a comment"
              maxLength={2000}
              value={el.text}
              onChange={(e) => editing.change(el.id, { text: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Escape' || sends(e)) {
                  e.preventDefault();
                  editing.start('');
                }
              }}
            />
          ) : (
            <>
              {[el, ...replies].map((message) => (
                <p key={message.id}>
                  <b>{message.by || 'Someone'}</b>
                  {message.text}
                </p>
              ))}
              <textarea
                className="cc-textarea"
                aria-label="Reply"
                placeholder="Reply"
                rows={1}
                maxLength={2000}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (!sends(e)) return;
                  e.preventDefault();
                  if (draft.trim()) editing.reply(el.id, draft.trim());
                  setDraft('');
                }}
              />
              <button type="button" onClick={() => editing.resolve(el.id)}>
                Resolve
              </button>
            </>
          )}
        </div>
      )}
    </>
  );
}

function ElementNode({ data: { el }, selected }: NodeProps<BoardNode>): ReactElement {
  const editing = useContext(EditingContext);
  const joins = el.type === 'shape' || el.type === 'section' || el.type === 'table' || el.type === 'image';
  const writes = el.type !== 'stroke' && el.type !== 'image' && el.type !== 'comment';
  return (
    <div className={`kp-wb-el is-${el.type === 'shape' ? el.kind : el.type} is-${el.color}`} onDoubleClick={() => writes && editing.start(el.id)}>
      {el.type !== 'stroke' && el.type !== 'comment' && (
        <NodeResizer isVisible={selected} keepAspectRatio={el.type === 'image'} minWidth={60} minHeight={36} onResizeStart={editing.remember} onResize={(_, box) => editing.resize(el.id, box)} />
      )}
      {el.type === 'stroke' ? (
        <svg width={el.w} height={el.h} overflow="visible" aria-label="Pen line">
          <polyline points={(el.points ?? []).join(' ')} />
        </svg>
      ) : el.type === 'image' ? (
        <img src={el.src} alt={el.text || 'Picture'} draggable={false} />
      ) : el.type === 'table' ? (
        <Table el={el} selected={selected} />
      ) : el.type === 'comment' ? (
        <Comment el={el} selected={selected} />
      ) : (
        <Words el={el} />
      )}
      {joins && SIDES.map((side) => <Handle key={side} id={side} type="source" position={side} />)}
    </div>
  );
}

export const NODE_TYPES = { element: ElementNode };
