// The Brain of one project as the desktop sees it: four scopes, kept apart, in one reply.
export type BrainNoteScope = 'owner' | 'team' | 'project' | 'agent';

export const BRAIN_NOTE_KINDS = [
  'context',
  'decision',
  'standard',
  'policy',
  'lesson',
  'runbook',
  'pattern',
  'preference',
  'memory',
] as const;
export type BrainNoteKind = (typeof BRAIN_NOTE_KINDS)[number];

export interface BrainNoteRecord {
  id: string;
  scope: BrainNoteScope;
  scopeId: string;
  kind: string;
  title: string;
  content: string;
  tags: string[];
  status: string;
  version: number;
  sourceEntryId: string | null;
  updatedAt: string;
}

export interface BrainNotesView {
  teamId: string | null;
  agents: Array<{ id: string; name: string; role: string }>;
  notes: BrainNoteRecord[];
  ownerVisible: boolean;
  /** Scopes that could not be read, so an empty Brain is never confused with a failed one. */
  unavailable: string[];
}
