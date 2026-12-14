import type { Project } from '../../../shared/commandCenter';

// Readable on both the dark and the light themes.
const COLORS = ['#cba6f7', '#89b4fa', '#a6e3a1', '#fab387', '#f5c2e7', '#94e2d5', '#f9e2af', '#74c7ec'];

/** Every project keeps one colour: its place in the order of creation. */
export function projectColor(projects: Project[], projectId: string | undefined): string {
  const order = [...projects].sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? '') || a.id.localeCompare(b.id));
  const index = order.findIndex((project) => project.id === projectId);
  return index < 0 ? 'var(--cc-text-3)' : COLORS[index % COLORS.length]!;
}
