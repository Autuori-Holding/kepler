// The agent market: ready-made agents read from folders on this machine.
export interface CatalogEntry {
  /** Also the agent's slug on the control plane, so that adding it twice keeps one agent. */
  id: string;
  name: string;
  description: string;
  /** Where it comes from: the person's own library or a downloaded collection. */
  source: string;
  division: string;
  /** Characters of instructions, repeated in every order the agent receives. */
  size: number;
}

export interface CatalogAgent extends CatalogEntry {
  instructions: string;
}

export interface TeamSuggestion {
  id: string;
  reason: string;
}
