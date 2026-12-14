// The file explorer of a Brain: one root per vault, folders from the titles, notes to drag around.
import { useState, type DragEvent, type ReactElement } from 'react';
import { ChevronRight, FilePlus, FileText, Folder as FolderIcon } from 'lucide-react';
import type { BrainNoteRecord } from '../../../../../shared/brainNotes';
import { noteName } from '../../brainGraph';
import { folderTree, vaultOf, type Folder, type Vault } from '../../vaultModel';
import { VAULT_COLORS } from './GraphPane';

interface Props {
  vaults: Vault[];
  notes: BrainNoteRecord[];
  current?: string;
  unavailable: string[];
  onOpen: (id: string) => void;
  onNew: (vault: Vault, folder: string) => void;
  onMove: (note: BrainNoteRecord, title: string) => void;
}

export function VaultTree({ vaults, notes, current, unavailable, onOpen, onNew, onMove }: Props): ReactElement {
  // Only what was clicked is remembered; the rest opens by itself unless it holds nothing.
  const [clicked, setClicked] = useState<ReadonlyMap<string, boolean>>(new Map());
  const agents = vaults.filter((vault) => vault.scope === 'agent');
  const withNotes = new Set(notes.map(vaultOf));
  const isOpen = (key: string): boolean => clicked.get(key) ?? (key === 'agents' ? agents.some((vault) => withNotes.has(vault.id)) : !key.startsWith('agent:') || withNotes.has(key.split('/')[0]!));
  const toggle = (key: string): void => setClicked((all) => new Map(all).set(key, !isOpen(key)));

  /** A note dropped on a folder of its own vault moves there. */
  const drop = (vault: Vault, folder: string) => ({
    onDragOver: (e: DragEvent) => e.preventDefault(),
    onDrop: (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const note = notes.find((item) => item.id === e.dataTransfer.getData('text/note'));
      const title = note && `${folder}${noteName(note.title)}`;
      if (note && vaultOf(note) === vault.id && title !== note.title) onMove(note, title!);
    },
  });

  const row = (vault: Vault, key: string, path: string, label: ReactElement, folder: Folder): ReactElement => (
    <li key={key} role="treeitem" aria-expanded={isOpen(key)} aria-selected={false}>
      <div className="kp-files-row" {...drop(vault, path)}>
        <button type="button" onClick={() => toggle(key)}>
          <ChevronRight size={13} aria-hidden="true" className="kp-files-arrow" />
          {label}
        </button>
        <button type="button" className="kp-files-new" aria-label={`New note in ${path || vault.label}`} title="New note here" onClick={() => onNew(vault, path)}>
          <FilePlus size={13} aria-hidden="true" />
        </button>
      </div>
      {isOpen(key) && (
        <ul role="group">
          {folder.folders.map((sub) =>
            row(
              vault,
              `${vault.id}/${sub.path}`,
              sub.path,
              <>
                <FolderIcon size={13} aria-hidden="true" />
                <span>{sub.name}</span>
              </>,
              sub,
            ),
          )}
          {folder.notes.map((note) => (
            <li key={note.id} role="treeitem" aria-selected={note.id === current}>
              <button type="button" className="kp-files-note" draggable onDragStart={(e) => e.dataTransfer.setData('text/note', note.id)} onClick={() => onOpen(note.id)} title={note.title}>
                <FileText size={13} aria-hidden="true" />
                <span>{noteName(note.title)}</span>
                {note.status === 'active' && <i title="Agents read this note" />}
              </button>
            </li>
          ))}
        </ul>
      )}
    </li>
  );

  const root = (vault: Vault): ReactElement => {
    const inside = notes.filter((note) => vaultOf(note) === vault.id);
    return row(
      vault,
      vault.id,
      '',
      <>
        <b style={{ background: VAULT_COLORS[vault.scope] }} />
        <strong>{vault.label}</strong>
        <small>{unavailable.includes(vault.scope) ? 'unreadable' : inside.length}</small>
      </>,
      folderTree(inside),
    );
  };

  return (
    <ul className="kp-files" role="tree" aria-label="Vaults">
      {vaults.filter((vault) => vault.scope === 'project' || vault.scope === 'team').map(root)}
      {agents.length > 0 && (
        <li role="treeitem" aria-expanded={isOpen('agents')} aria-selected={false}>
          <div className="kp-files-row">
            <button type="button" onClick={() => toggle('agents')}>
              <ChevronRight size={13} aria-hidden="true" className="kp-files-arrow" />
              <b style={{ background: VAULT_COLORS.agent }} />
              <strong>Agents</strong>
              <small>{agents.length}</small>
            </button>
          </div>
          {isOpen('agents') && <ul role="group">{agents.map(root)}</ul>}
        </li>
      )}
      {vaults.filter((vault) => vault.scope === 'owner').map(root)}
    </ul>
  );
}
