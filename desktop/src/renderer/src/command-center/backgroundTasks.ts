import type { TaskStatus } from '../../../shared/commandCenter';

/** How a board card shows under Background Tasks, or null when it is not working in the background. A card
 * nobody has started (backlog, to do) is a plan, not a task in the background. */
export function backgroundTaskStatus(status: TaskStatus): 'running' | 'failed' | 'done' | null {
  switch (status) {
    case 'in_progress':
    case 'in_review':
      return 'running';
    case 'blocked':
      return 'failed';
    case 'done':
      return 'done';
    default:
      return null;
  }
}
