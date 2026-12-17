/**
 * Whether a key event's target (or the focused element) is a field that takes typing: an input, textarea, select,
 * contenteditable or combobox. There, ⌘Z and single-letter keys belong to the field, not to Kepler.
 */
export const inTextField = (target: EventTarget | null): boolean => {
  const el = target as (Element & { isContentEditable?: boolean }) | null;
  return typeof el?.closest === 'function' && (!!el.isContentEditable || !!el.closest('input,textarea,select,[contenteditable],[role="combobox"]'));
};
