// The whiteboard of a project: an endless canvas of blocks, sections, words, pen lines and arrows.
import { createContext, useContext, useEffect, useMemo, useRef, useState, type PointerEvent, type ReactElement } from 'react';
import {
  Background,
  BackgroundVariant,
  ConnectionMode,
  Controls,
  Handle,
  MarkerType,
  NodeResizer,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type EdgeChange,
  type Node,
  type NodeChange,
  type NodeProps,
} from '@xyflow/react';
import { Circle, Diamond, Frame, MousePointer2, Pencil, Square, StickyNote, Trash2, Type, Undo2 } from 'lucide-react';
import '@xyflow/react/dist/style.css';
import './whiteboard.css';
import { BOARD_COLORS, SIZES, nextId, strokeFrom, without, type BoardColor, type BoardElement } from '../boardModel';
import { useBoard } from '../useBoard';

type Tool = 'select' | 'note' | 'box' | 'ellipse' | 'diamond' | 'section' | 'text' | 'pen';
const TOOLS: ReadonlyArray<{ id: Tool; label: string; key: string; Icon: typeof Square }> = [
  { id: 'select', label: 'Select', key: 'v', Icon: MousePointer2 },
  { id: 'note', label: 'Sticky note', key: 'n', Icon: StickyNote },
  { id: 'box', label: 'Box', key: 'r', Icon: Square },
  { id: 'ellipse', label: 'Ellipse', key: 'o', Icon: Circle },
  { id: 'diamond', label: 'Diamond', key: 'd', Icon: Diamond },
  { id: 'section', label: 'Section', key: 's', Icon: Frame },
  { id: 'text', label: 'Text', key: 't', Icon: Type },
  { id: 'pen', label: 'Pen', key: 'p', Icon: Pencil },
];

type BoardNode = Node<{ el: BoardElement }>;

interface Editing {
  id: string;
  start: (id: string) => void;
  write: (id: string, text: string) => void;
  resize: (id: string, box: { x: number; y: number; width: number; height: number }) => void;
  remember: () => void;
}
const EditingContext = createContext<Editing>({ id: '', start: () => {}, write: () => {}, resize: () => {}, remember: () => {} });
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
      onChange={(e) => editing.write(el.id, e.target.value)}
      onBlur={() => editing.start('')}
      onKeyDown={(e) => e.key === 'Escape' && editing.start('')}
    />
  );
}

function ElementNode({ data: { el }, selected }: NodeProps<BoardNode>): ReactElement {
  const editing = useContext(EditingContext);
  const joins = el.type === 'shape' || el.type === 'section';
  return (
    <div
      className={`kp-wb-el is-${el.type === 'shape' ? el.kind : el.type} is-${el.color}`}
      onDoubleClick={() => el.type !== 'stroke' && editing.start(el.id)}
    >
      {el.type !== 'stroke' && (
        <NodeResizer isVisible={selected} minWidth={60} minHeight={36} onResizeStart={editing.remember} onResize={(_, box) => editing.resize(el.id, box)} />
      )}
      {el.type === 'stroke' ? (
        <svg width={el.w} height={el.h} overflow="visible" aria-label="Pen line">
          <polyline points={(el.points ?? []).join(' ')} />
        </svg>
      ) : (
        <Words el={el} />
      )}
      {joins && SIDES.map((side) => <Handle key={side} id={side} type="source" position={side} />)}
    </div>
  );
}

const NODE_TYPES = { element: ElementNode };

/** The side of each block that faces the other, so an arrow takes the short way. */
function sides(a: BoardElement, b: BoardElement): { sourceHandle: Position; targetHandle: Position } {
  const dx = b.x + b.w / 2 - (a.x + a.w / 2);
  const dy = b.y + b.h / 2 - (a.y + a.h / 2);
  if (Math.abs(dx) > Math.abs(dy)) {
    return dx > 0 ? { sourceHandle: Position.Right, targetHandle: Position.Left } : { sourceHandle: Position.Left, targetHandle: Position.Right };
  }
  return dy > 0 ? { sourceHandle: Position.Bottom, targetHandle: Position.Top } : { sourceHandle: Position.Top, targetHandle: Position.Bottom };
}

function Canvas({ projectId }: { projectId: string }): ReactElement {
  const { elements, setElements, ready, error, remember, undo } = useBoard(projectId);
  const [tool, setTool] = useState<Tool>('select');
  const [color, setColor] = useState<BoardColor | ''>('');
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [editingId, setEditingId] = useState('');
  const [ink, setInk] = useState<Array<{ x: number; y: number }>>([]);
  const pen = useRef<Array<{ x: number; y: number }>>([]);
  const flow = useReactFlow();
  const fitted = useRef(false);

  useEffect(() => {
    if (!ready || fitted.current || !elements.length) return;
    fitted.current = true;
    // The toolbar sits over the bottom edge.
    requestAnimationFrame(() => void flow.fitView({ padding: { top: '24px', left: '56px', right: '24px', bottom: '88px' }, maxZoom: 1 }));
  }, [ready, elements.length, flow]);

  const change = (id: string, patch: Partial<BoardElement>): void =>
    setElements((all) => all.map((el) => (el.id === id ? { ...el, ...patch } : el)));
  const remove = (ids: ReadonlySet<string>): void => {
    if (!ids.size) return;
    remember();
    setElements((all) => without(all, ids));
    setSelected(new Set());
  };

  const nodes = useMemo(
    (): BoardNode[] =>
      elements
        .filter((el) => el.type !== 'arrow')
        .map((el) => ({
          id: el.id,
          type: 'element',
          position: { x: el.x, y: el.y },
          width: el.w,
          height: el.h,
          measured: { width: el.w, height: el.h },
          zIndex: el.type === 'section' ? -1 : 0,
          selected: selected.has(el.id),
          data: { el },
        })),
    [elements, selected],
  );
  const edges = useMemo((): Edge[] => {
    const byId = new Map(elements.map((el) => [el.id, el]));
    return elements.flatMap((el) => {
      const from = el.type === 'arrow' ? byId.get(el.from!) : undefined;
      const to = el.type === 'arrow' ? byId.get(el.to!) : undefined;
      if (!from || !to) return [];
      return [{ id: el.id, source: from.id, target: to.id, ...sides(from, to), type: 'smoothstep', label: el.text || undefined, selected: selected.has(el.id), markerEnd: { type: MarkerType.ArrowClosed } }];
    });
  }, [elements, selected]);

  const select = (id: string, on: boolean): void =>
    setSelected((all) => {
      const next = new Set(all);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  const onNodesChange = (changes: Iterable<NodeChange<BoardNode>>): void => {
    const gone = new Set<string>();
    for (const c of changes) {
      if (c.type === 'position' && c.position) change(c.id, { x: Math.round(c.position.x), y: Math.round(c.position.y) });
      else if (c.type === 'select') select(c.id, c.selected);
      else if (c.type === 'remove') gone.add(c.id);
    }
    remove(gone);
  };
  const onEdgesChange = (changes: Iterable<EdgeChange>): void => {
    const gone = new Set<string>();
    for (const c of changes) {
      if (c.type === 'select') select(c.id, c.selected);
      else if (c.type === 'remove') gone.add(c.id);
    }
    remove(gone);
  };

  const place = (at: { x: number; y: number }): void => {
    if (tool === 'select' || tool === 'pen') return;
    const size = SIZES[tool];
    const id = nextId(elements)();
    remember();
    setElements((all) => {
      const el: BoardElement = {
        id,
        type: tool === 'section' || tool === 'text' ? tool : 'shape',
        ...(tool === 'section' || tool === 'text' ? {} : { kind: tool }),
        x: Math.round(at.x - size.w / 2),
        y: Math.round(at.y - size.h / 2),
        ...size,
        text: tool === 'section' ? 'Section' : '',
        color: color || (tool === 'note' ? 'yellow' : tool === 'box' || tool === 'ellipse' || tool === 'diamond' ? 'blue' : 'gray'),
      };
      return tool === 'section' ? [el, ...all] : [...all, el];
    });
    setEditingId(id);
    setTool('select');
  };

  const paint = (next: BoardColor): void => {
    setColor(next);
    if (!selected.size) return;
    remember();
    setElements((all) => all.map((el) => (selected.has(el.id) ? { ...el, color: next } : el)));
  };

  const at = (e: PointerEvent): { x: number; y: number } => flow.screenToFlowPosition({ x: e.clientX, y: e.clientY });
  const penUp = (): void => {
    const stroke = strokeFrom(pen.current, nextId(elements)(), color || 'gray');
    pen.current = [];
    setInk([]);
    if (!stroke) return;
    remember();
    setElements((all) => [...all, stroke]);
  };

  const editing = useMemo(
    (): Editing => ({
      id: editingId,
      start: (id) => {
        if (id) remember();
        setEditingId(id);
      },
      write: (id, text) => change(id, { text }),
      resize: (id, box) => change(id, { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.width), h: Math.round(box.height) }),
      remember,
    }),
    [editingId, remember], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const arrow = selected.size === 1 ? elements.find((el) => el.type === 'arrow' && selected.has(el.id)) : undefined;

  return (
    <EditingContext.Provider value={editing}>
      <div
        className={`kp-wb is-${tool}`}
        role="application"
        aria-label="Whiteboard"
        tabIndex={0}
        onKeyDown={(e) => {
          if ((e.target as HTMLElement).closest('input, textarea')) return;
          if ((e.ctrlKey || e.metaKey) && e.key === 'z') {
            e.preventDefault();
            undo();
          } else if (!e.ctrlKey && !e.metaKey && !e.altKey) {
            const next = TOOLS.find((t) => t.key === e.key);
            if (next) setTool(next.id);
          }
        }}
      >
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={NODE_TYPES}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onNodeDragStart={remember}
          onConnect={({ source, target }) => {
            if (!source || !target || source === target) return;
            remember();
            setElements((all) => [...all, { id: nextId(all)(), type: 'arrow', from: source, to: target, x: 0, y: 0, w: 0, h: 0, text: '', color: 'gray' }]);
          }}
          onPaneClick={(e) => place(flow.screenToFlowPosition({ x: e.clientX, y: e.clientY }))}
          connectionMode={ConnectionMode.Loose}
          deleteKeyCode={['Backspace', 'Delete']}
          zoomOnDoubleClick={false}
          minZoom={0.1}
          proOptions={{ hideAttribution: false }}
        >
          <Background variant={BackgroundVariant.Dots} gap={20} />
          <Controls showInteractive={false} position="top-left" />
        </ReactFlow>

        {tool === 'pen' && (
          <svg
            className="kp-wb-pen"
            aria-label="Draw here"
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId);
              pen.current = [at(e)];
            }}
            onPointerMove={(e) => {
              if (!pen.current.length) return;
              pen.current.push(at(e));
              const box = e.currentTarget.getBoundingClientRect();
              setInk((all) => [...all, { x: e.clientX - box.left, y: e.clientY - box.top }]);
            }}
            onPointerUp={penUp}
          >
            <polyline points={ink.map((p) => `${p.x},${p.y}`).join(' ')} />
          </svg>
        )}

        <div className="kp-wb-bar" role="toolbar" aria-label="Drawing tools">
          {TOOLS.map(({ id, label, key, Icon }) => (
            <button key={id} type="button" aria-label={label} title={`${label} (${key.toUpperCase()})`} aria-pressed={tool === id} onClick={() => setTool(id)}>
              <Icon size={16} aria-hidden="true" />
            </button>
          ))}
          <span className="kp-wb-colors" role="group" aria-label="Color">
            {BOARD_COLORS.map((name) => (
              <button key={name} type="button" className={`is-${name}`} aria-label={name} aria-pressed={color === name} onClick={() => paint(name)} />
            ))}
          </span>
          {arrow && (
            <input className="cc-input" aria-label="Arrow label" placeholder="Arrow label" maxLength={200} value={arrow.text} onChange={(e) => change(arrow.id, { text: e.target.value })} />
          )}
          <button type="button" aria-label="Undo" title="Undo (Ctrl+Z)" onClick={undo}>
            <Undo2 size={16} aria-hidden="true" />
          </button>
          <button type="button" aria-label="Delete" title="Delete" disabled={!selected.size} onClick={() => remove(selected)}>
            <Trash2 size={16} aria-hidden="true" />
          </button>
        </div>

        {(!ready || error) && (
          <p className="kp-wb-state" role={error ? 'alert' : 'status'}>
            {error || 'Opening the whiteboard…'}
          </p>
        )}
      </div>
    </EditingContext.Provider>
  );
}

export function Whiteboard({ projectId }: { projectId: string }): ReactElement {
  // A new project is a new drawing, with its own history and view.
  return (
    <ReactFlowProvider key={projectId}>
      <Canvas projectId={projectId} />
    </ReactFlowProvider>
  );
}
