// What the Mandates tab says about the background worker and about each mandate, in words an owner reads:
// no process numbers, no internal mode names, and a reason whenever something is not running.

const MODES: Record<string, string> = {
  embedded_bff: 'inside this app',
  standalone: 'as its own service',
  external: 'on another machine',
};

export function modeLabel(mode: string): string {
  return MODES[mode] ?? mode.replaceAll('_', ' ');
}

export interface DaemonLike {
  enabled?: boolean;
  mode?: string;
  ticksCompleted?: number;
}

/** One sentence for the worker that checks the mandates. */
export function daemonLine(state: DaemonLike): string {
  const done = state.ticksCompleted ?? 0;
  const checks = done === 1 ? '1 check done' : `${done} checks done`;
  return `${state.enabled ? 'Running' : 'Paused'} ${modeLabel(state.mode ?? 'embedded_bff')} · ${checks}`;
}

export interface MandateLike {
  status: string;
  spentBudgetUsd: number;
  maxCycleBudgetUsd: number;
}

const usd = (value: number): string => `$${Number.isInteger(value) ? value : value.toFixed(2)}`;

/** Why a mandate is not running, or null while it is. */
export function mandateWhy(mandate: MandateLike): string | null {
  switch (mandate.status) {
    case 'active':
      return null;
    case 'paused':
      return 'Paused: it checks nothing until you resume it.';
    case 'halted_budget':
      return `Stopped: it spent ${usd(mandate.spentBudgetUsd)} of its ${usd(mandate.maxCycleBudgetUsd)} budget. Raise the budget to let it continue.`;
    case 'error':
      return 'Stopped by an error in its last cycle. Run it once to see the message.';
    default:
      return `Not running (${mandate.status.replaceAll('_', ' ')}).`;
  }
}

/** The word on a mandate's badge: what it is doing, not a generic "Blocked". */
export function mandateLabel(status: string): string {
  switch (status) {
    case 'active':
      return 'Active';
    case 'paused':
      return 'Paused';
    case 'halted_budget':
      return 'Budget spent';
    case 'error':
      return 'Error';
    default:
      return status.replaceAll('_', ' ');
  }
}
