/** The Orchestrator asks with `CHOICE: …` lines when a request is ambiguous; they become buttons. */
export function splitChoices(text: string): { body: string; choices: string[] } {
  const choices: string[] = [];
  const body: string[] = [];
  let fenced = false;
  for (const line of text.split('\n')) {
    if (line.trimStart().startsWith('```')) fenced = !fenced;
    const match = fenced ? null : /^\s*(?:[-*]\s+)?CHOICE:\s*(.+?)\s*$/.exec(line);
    if (match) choices.push(match[1]!.replace(/`|\*\*/g, ''));
    else body.push(line);
  }
  return { body: body.join('\n').trimEnd(), choices: choices.slice(0, 4) };
}
