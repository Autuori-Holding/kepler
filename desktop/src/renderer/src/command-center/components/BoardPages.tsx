// The pages of a whiteboard, who is on it and the export, in the corner of the canvas.
import { useState, type ReactElement } from 'react';
import { Download, Plus, Trash2 } from 'lucide-react';
import type { BoardPeer } from '../apiClient';
import { FIRST_PAGE } from '../boardModel';

/** One steady color per window. */
export const peerColor = (id: string): string => `hsl(${[...id].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7)} 75% 70%)`;

interface Props {
  pages: Array<{ id: string; name: string }>;
  page: string;
  peers: BoardPeer[];
  onOpen: (id: string) => void;
  onAdd: () => void;
  onRename: (id: string, name: string) => void;
  onRemove: (id: string) => void;
  onExport: (kind: 'png' | 'svg') => void;
}

export function BoardPages({ pages, page, peers, onOpen, onAdd, onRename, onRemove, onExport }: Props): ReactElement {
  const [renaming, setRenaming] = useState('');
  const [sure, setSure] = useState(false);
  return (
    <div className="kp-wb-pages">
      {peers.length > 0 && (
        <span className="kp-wb-here" aria-label={`Also here: ${peers.map((p) => p.name).join(', ')}`}>
          {peers.map((peer) => (
            <span key={peer.id} title={peer.name} style={{ background: peerColor(peer.id) }}>
              {peer.name.slice(0, 1).toUpperCase()}
            </span>
          ))}
        </span>
      )}
      <div role="tablist" aria-label="Pages">
        {pages.map((item) =>
          renaming === item.id ? (
            <input
              key={item.id}
              className="cc-input"
              autoFocus
              aria-label="Page name"
              defaultValue={item.name}
              maxLength={60}
              onFocus={(e) => e.currentTarget.select()}
              onBlur={(e) => {
                const name = e.currentTarget.value.trim();
                if (name && name !== item.name) onRename(item.id, name);
                setRenaming('');
              }}
              onKeyDown={(e) => (e.key === 'Enter' || e.key === 'Escape') && e.currentTarget.blur()}
            />
          ) : (
            <button key={item.id} type="button" role="tab" aria-selected={item.id === page} title="Double-click to rename" onClick={() => onOpen(item.id)} onDoubleClick={() => setRenaming(item.id)}>
              {item.name}
            </button>
          ),
        )}
      </div>
      <button type="button" aria-label="New page" title="New page" onClick={onAdd}>
        <Plus size={15} aria-hidden="true" />
      </button>
      {page !== FIRST_PAGE && (
        <button
          type="button"
          aria-label={sure ? 'Delete this page and its drawing' : 'Delete this page'}
          title={sure ? 'Click again to delete' : 'Delete this page'}
          className={sure ? 'is-sure' : ''}
          onBlur={() => setSure(false)}
          onClick={() => {
            if (!sure) return setSure(true);
            setSure(false);
            onRemove(page);
          }}
        >
          <Trash2 size={14} aria-hidden="true" />
        </button>
      )}
      <button type="button" title="Download this page as a PNG" onClick={() => onExport('png')}>
        <Download size={14} aria-hidden="true" /> PNG
      </button>
      <button type="button" title="Download this page as an SVG" onClick={() => onExport('svg')}>
        <Download size={14} aria-hidden="true" /> SVG
      </button>
    </div>
  );
}
