import type { ReactElement } from 'react';

export type MarketTab = 'market' | 'plugins' | 'skills';

const TABS: ReadonlyArray<{ id: MarketTab; label: string }> = [
  { id: 'market', label: 'Agents' },
  { id: 'plugins', label: 'Plugins' },
  { id: 'skills', label: 'Skills' },
];

/** Everything an agent can be given is installed in one place. */
export function MarketTabs({ active, onOpen }: { active: string; onOpen: (tab: MarketTab) => void }): ReactElement {
  return (
    <div className="kp-ag-segmented" role="tablist" aria-label="Market sections">
      {TABS.map((tab) => (
        <button key={tab.id} type="button" role="tab" aria-selected={active === tab.id} className={`kp-ag-seg-btn ${active === tab.id ? 'active' : ''}`} onClick={() => onOpen(tab.id)}>
          {tab.label}
        </button>
      ))}
    </div>
  );
}
