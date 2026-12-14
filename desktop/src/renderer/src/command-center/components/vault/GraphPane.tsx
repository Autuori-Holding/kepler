// The notes as dots and their links as lines, laid out by forces.
import { useEffect, useRef, useState, type ReactElement } from 'react';
import { Maximize, Minus, Plus } from 'lucide-react';
import { GraphCanvas } from '../../graphCanvas';
import type { GraphData } from '../../forceGraph';

export const VAULT_COLORS: Record<string, string> = { project: '#89b4fa', team: '#a6e3a1', agent: '#cba6f7', owner: '#f9e2af', missing: '#6c7086' };

interface Props {
  graph: GraphData;
  /** The note drawn in focus. */
  current?: string;
  query?: string;
  compact?: boolean;
  onOpen: (node: { id: string; label: string; kind: string }) => void;
}

export function GraphPane({ graph, current, query = '', compact = false, onOpen }: Props): ReactElement {
  const element = useRef<HTMLCanvasElement>(null);
  const engine = useRef<GraphCanvas | null>(null);
  const shown = useRef(graph);
  const open = useRef(onOpen);
  const [hover, setHover] = useState(-1);
  shown.current = graph;
  open.current = onOpen;

  useEffect(() => {
    const canvas = new GraphCanvas(
      element.current!,
      {
        onHover: setHover,
        onTap: (index) => {
          const node = shown.current.nodes[index];
          if (node) open.current(node);
        },
        onEscape: () => setHover(-1),
      },
      { compact, colors: (kind) => VAULT_COLORS[kind] ?? VAULT_COLORS.missing! },
    );
    engine.current = canvas;
    return () => canvas.destroy();
  }, [compact]);

  useEffect(() => {
    engine.current?.setGraph(graph);
    setHover(-1);
  }, [graph]);

  useEffect(() => {
    const needle = query.trim().toLowerCase();
    const matches = needle ? new Set(graph.nodes.flatMap((node, i) => (node.label.toLowerCase().includes(needle) ? [i] : []))) : null;
    const focus = hover >= 0 ? hover : graph.nodes.findIndex((node) => node.id === current);
    engine.current?.setHighlight(focus, matches);
  }, [graph, hover, query, current]);

  return (
    <div className={`kp-graph${compact ? ' is-compact' : ''}`}>
      <canvas ref={element} tabIndex={0} role="img" aria-label={`Graph of ${graph.nodes.length} notes and ${graph.links.length} links`} />
      {!compact && (
        <div className="kp-graph-zoom">
          <button type="button" aria-label="Zoom in" onClick={() => engine.current?.zoomBy(1.3)}>
            <Plus size={14} aria-hidden="true" />
          </button>
          <button type="button" aria-label="Zoom out" onClick={() => engine.current?.zoomBy(1 / 1.3)}>
            <Minus size={14} aria-hidden="true" />
          </button>
          <button type="button" aria-label="Fit" onClick={() => engine.current?.fit()}>
            <Maximize size={14} aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
}
