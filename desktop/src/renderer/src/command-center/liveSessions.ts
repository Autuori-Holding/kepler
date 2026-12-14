import type { HerdrSession, HerdrSessionState } from '../../../shared/commandCenter';

const LABEL: Record<HerdrSessionState, string> = {
  starting: 'Starting',
  running: 'Working',
  idle: 'Idle',
  awaiting_input: 'Waiting for you',
  completed: 'Done',
  failed: 'Failed',
  stopped: 'Stopped',
  disconnected: 'Offline',
  runtime_unavailable: 'Not installed',
};

export function sessionLabel(state: HerdrSessionState): string {
  return LABEL[state] ?? state;
}

const ORDER: Partial<Record<HerdrSessionState, number>> = { awaiting_input: 0, running: 1, starting: 1, failed: 2 };

/** The sessions worth a row: stopped ones are history, the ones waiting for an answer come first. */
export function liveSessions(sessions: HerdrSession[]): HerdrSession[] {
  return sessions
    .filter((s) => s.state !== 'stopped')
    .sort((a, b) => (ORDER[a.state] ?? 3) - (ORDER[b.state] ?? 3) || (b.lastActivityAt ?? '').localeCompare(a.lastActivityAt ?? ''));
}

// Terminal colour codes mean nothing outside a terminal.
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, 'g');

/** The end of what a session printed, as plain text. */
export function sessionText(session: HerdrSession, lines = 200): string {
  const all = session.terminalLines?.length ? session.terminalLines : session.terminalBuffer;
  return (all ?? [])
    .slice(-lines)
    .map((line) => line.text.replace(ANSI, ''))
    .join('\n');
}
