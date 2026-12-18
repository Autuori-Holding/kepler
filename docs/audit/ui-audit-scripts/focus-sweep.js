() => {
  const SEL = 'a[href],button,input,select,textarea,summary,[tabindex],[role=button],[role=menuitem],[role=tab],[role=option],[contenteditable=true]';
  const props = ['outlineStyle', 'outlineWidth', 'outlineColor', 'boxShadow', 'borderColor', 'backgroundColor', 'color', 'textDecorationLine', 'filter', 'opacity'];
  const snap = (el) => { const s = getComputedStyle(el); return props.map((p) => s[p]).join('|'); };
  const chain = (el) => { const out = [el]; let p = el.parentElement; for (let i = 0; i < 4 && p; i += 1) { out.push(p); p = p.parentElement; } return out; };
  const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && !el.disabled && el.tabIndex >= 0; };
  const els = [...document.querySelectorAll(SEL)].filter(visible);
  const seen = new Set();
  const bad = [];
  const double = [];
  document.activeElement?.blur?.();
  for (const el of els) {
    const c = chain(el);
    const before = c.map(snap);
    el.focus({ focusVisible: true, preventScroll: true });
    const fv = el.matches(':focus-visible');
    const after = c.map(snap);
    const own = getComputedStyle(el);
    const hasOutline = own.outlineStyle !== 'none' && parseFloat(own.outlineWidth) > 0;
    const changed = after.some((a, i) => a !== before[i]);
    const ancestorChanged = after.some((a, i) => i > 0 && a !== before[i]);
    el.blur();
    if (!fv) continue;
    if (hasOutline && ancestorChanged && ['TEXTAREA','INPUT'].includes(el.tagName)) { const k=`D${el.tagName}.${el.className}`; if(!seen.has(k)){seen.add(k); double.push({tag: el.tagName.toLowerCase(), cls: String(el.className).slice(0,80), label: el.getAttribute('aria-label')||el.placeholder||''});} }
    if (!hasOutline && !changed) {
      const label = el.getAttribute('aria-label') || el.textContent?.trim().slice(0, 40) || el.placeholder || '';
      const key = `${el.tagName}.${el.className}`;
      if (seen.has(key)) continue;
      seen.add(key);
      bad.push({ tag: el.tagName.toLowerCase(), cls: String(el.className).slice(0, 80), label });
    }
  }
  return { focusable: els.length, withoutIndicator: bad, doubleIndicator: double };
}
