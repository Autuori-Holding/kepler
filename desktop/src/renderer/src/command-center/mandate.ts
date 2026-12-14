// What a new or edited agent will be given, in plain sentences, built from the form as it is.
export interface MandateInput {
  name: string;
  project?: string;
  vertical?: { name: string; mission: string };
  model: string;
  tools: string[];
  skills: string[];
  mcps: string[];
  plugins: string[];
  maxRuns: number;
  maxCostUsd: number;
  instructions: string;
}

export interface MandateLine {
  label: string;
  value: string;
  /** Nothing chosen: shown muted so the gap is visible before saving. */
  empty: boolean;
}

function list(label: string, items: string[], none: string): MandateLine {
  const names = items.map((item) => item.trim()).filter(Boolean);
  return { label, value: names.length > 0 ? names.join(', ') : none, empty: names.length === 0 };
}

export function buildMandate(input: MandateInput): { title: string; lines: MandateLine[] } {
  const instructions = input.instructions.trim().replace(/\s+/g, ' ');
  return {
    title: `${input.name.trim() || 'New agent'}${input.vertical ? `, ${input.vertical.name}` : ''}`,
    lines: [
      { label: 'Job', value: input.vertical?.mission.trim() || 'No vertical chosen', empty: !input.vertical },
      { label: 'Project', value: input.project ?? 'No project chosen', empty: !input.project },
      { label: 'Model', value: input.model.trim() || 'auto', empty: false },
      list('Tools', input.tools, 'No tools listed'),
      list('Skills', input.skills, 'No skills'),
      list('MCP servers', input.mcps, 'None'),
      list('Plugins', input.plugins, 'None'),
      { label: 'Limits', value: `$${input.maxCostUsd} per run, ${input.maxRuns} run${input.maxRuns === 1 ? '' : 's'} at once`, empty: false },
      {
        label: 'Own instructions',
        value: instructions ? (instructions.length > 180 ? `${instructions.slice(0, 180)}…` : instructions) : 'None',
        empty: !instructions,
      },
    ],
  };
}
