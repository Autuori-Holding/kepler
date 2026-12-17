// Repeated tool-call breaker, shared by every gateway and every tool loop (plain Chats' web tools and Kepler Agent).
// A model that keeps asking for the exact same tool with the exact same arguments gets the same answer; after
// REPEAT_LIMIT such calls in one turn the breaker trips, tells the model to stop, and the loop gets one last turn
// with no tools to answer from what it already has. A call whose result changed is progress and resets its count;
// a successful write clears every count. No gateway kind or host is inspected: the same guard applies to Anthropic,
// OpenAI, every OpenAI-compatible server (a local runtime or a remote gateway alike) and the house model.

export const REPEAT_LIMIT = 3;

export interface RepeatResult {
  count: number;
  loop: boolean;
  note?: string;
}

/** A stable identity for a call's name and arguments, with object keys sorted at every depth. */
export function callKey(name: string, args: Record<string, unknown>): string {
  const stable = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === 'object') {
      const o = value as Record<string, unknown>;
      return Object.fromEntries(Object.keys(o).sort().map((k) => [k, stable(o[k])]));
    }
    return value;
  };
  let body: string;
  try {
    body = JSON.stringify(stable(args));
  } catch {
    body = String(args);
  }
  return `${name}\u0000${body}`;
}

export function repeatNote(name: string, count: number): string {
  return `You already called ${name} with the same arguments ${count} times and got the same result each time. Stop repeating it: use the result you already have or change the arguments, then answer.`;
}

export function skippedNote(name: string): string {
  return `Skipped ${name}: a repeated tool call already stopped tool use in this turn. Use the results you already have and answer.`;
}

export class RepeatGuard {
  private seen = new Map<string, { result: string; count: number }>();
  private tripped = false;

  constructor(private readonly limit = REPEAT_LIMIT) {}

  /** True once an exact repeated call with the same result reached the limit. */
  get stopped(): boolean {
    return this.tripped;
  }

  /**
   * Record one completed call's result. An exact repeat with the same result counts up; a changed result means
   * progress and starts its count again. Reaching the limit trips the guard and returns the guidance note.
   */
  record(name: string, args: Record<string, unknown>, result: string): RepeatResult {
    if (this.tripped) return { count: this.limit, loop: true };
    const key = callKey(name, args);
    const prev = this.seen.get(key);
    const count = prev && prev.result === result ? prev.count + 1 : 1;
    this.seen.set(key, { result, count });
    if (count >= this.limit) {
      this.tripped = true;
      return { count, loop: true, note: repeatNote(name, count) };
    }
    return { count, loop: false };
  }

  /** Run one call through the breaker, appending the stop note to the result that trips it. */
  async run(name: string, args: Record<string, unknown>, call: () => Promise<string>): Promise<string> {
    if (this.tripped) return skippedNote(name);
    const result = await call();
    const check = this.record(name, args, result);
    return check.note ? `${result}\n\n${check.note}` : result;
  }

  /** A successful state change clears every repeat count: a write is progress, never a repeated loop. */
  clear(): void {
    this.seen.clear();
    this.tripped = false;
  }
}
