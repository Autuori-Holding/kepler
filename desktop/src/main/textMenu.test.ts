import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ Menu: { buildFromTemplate: vi.fn() } }));
const { textMenuItems } = await import('./textMenu');

const flags = { canUndo: false, canRedo: false, canCut: false, canCopy: true, canPaste: true, canSelectAll: true, canDelete: false, canEditRichly: false };
const roles = (items: ReturnType<typeof textMenuItems>) => items.map((i) => (i.type === 'separator' ? '-' : `${i.role}${i.enabled === false ? ' (off)' : ''}`));

describe('right-click on text', () => {
  it('offers Copy on selected text, such as a Kepler Agent reply', () => {
    expect(roles(textMenuItems({ isEditable: false, selectionText: 'Moved YJ-41 to Friday', editFlags: flags }))).toEqual(['copy']);
  });

  it('offers nothing without a selection, so the right-click stays quiet', () => {
    expect(textMenuItems({ isEditable: false, selectionText: '', editFlags: flags })).toEqual([]);
    expect(textMenuItems({ isEditable: false, selectionText: ' \n', editFlags: flags })).toEqual([]);
  });

  it('in a field, offers Cut, Copy, Paste and Select All as the field allows', () => {
    expect(roles(textMenuItems({ isEditable: true, selectionText: 'ask', editFlags: flags }))).toEqual(['cut (off)', 'copy', 'paste', '-', 'selectAll']);
  });
});
