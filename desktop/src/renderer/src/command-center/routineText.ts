import type { RoutineTrigger } from '../../../shared/routines';

const two = (n: number): string => String(n).padStart(2, '0');

export function describeTrigger(trigger: RoutineTrigger): string {
  switch (trigger.kind) {
    case 'manual':
      return 'by hand';
    case 'every':
      return trigger.minutes % 60 === 0 ? `every ${trigger.minutes / 60}h` : `every ${trigger.minutes} min`;
    case 'daily':
      return `daily at ${two(trigger.hour)}:${two(trigger.minute)}`;
    case 'card_failed':
      return 'when a worker fails';
    case 'card_ready':
      return 'when work is ready';
  }
}

export function sinceLabel(at: string, now: number = Date.now()): string {
  const minutes = Math.floor((now - Date.parse(at)) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} h ago`;
  return `${Math.floor(minutes / 1440)} d ago`;
}
