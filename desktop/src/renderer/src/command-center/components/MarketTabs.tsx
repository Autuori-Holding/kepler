import type { ReactElement } from 'react';

export type MarketTab = 'market' | 'plugins' | 'runs' | 'team';

const TABS: ReadonlyArray<{ id: MarketTab; label: string }> = [
  { id: 'market', label: 'Agents' },
  { id: 'plugins', label: 'Plugins' },
  { id: 'runs', label: 'Runs' },
  { id: 'team', label: 'Teams' },
];

/** Agents and plugins live in one place: the Market. */
export function MarketTabs({ active, onOpen, runs = 0 }: { active: string; onOpen: (tab: MarketTab) => void; runs?: number }): ReactElement {
  return (
    <div className="kp-ag-segmented" role="tablist" aria-label="Market sections">
      {TABS.map((tab) => (
        <button key={tab.id} type="button" role="tab" aria-selected={active === tab.id} className={`kp-ag-seg-btn ${active === tab.id ? 'active' : ''}`} onClick={() => onOpen(tab.id)}>
          {tab.label}
          {tab.id === 'runs' && runs > 0 ? ` (${runs})` : ''}
        </button>
      ))}
    </div>
  );
}
