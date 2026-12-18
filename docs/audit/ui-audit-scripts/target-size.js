async () => {
  const labels = ['Automations','Task board','Brain','Market','Orchestrator chat','Workspace Editor'];
  const SEL = 'button,a[href],input:not([type=hidden]):not([type=checkbox]):not([type=radio]),select,textarea,[role=button],[role=tab],[role=menuitem],[role=switch],[role=checkbox]';
  const vis = (el) => { const r = el.getBoundingClientRect(); if (r.width === 0 || r.height === 0) return false; let n = el; while (n && n !== document.body) { const s = getComputedStyle(n); if (s.display === 'none' || s.visibility === 'hidden' || n.hasAttribute('inert') || n.getAttribute('aria-hidden') === 'true') return false; n = n.parentElement; } return r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight; };
  const circleHitsRect = (cx, cy, r, b) => { const x = Math.max(b.left, Math.min(cx, b.right)); const y = Math.max(b.top, Math.min(cy, b.bottom)); return (cx - x) ** 2 + (cy - y) ** 2 < r * r; };
  const out = {};
  for (const l of labels) {
    const b = document.querySelector(`[aria-label="${l}"]`);
    if (b) { b.click(); await new Promise(r => setTimeout(r, 700)); }
    const els = [...document.querySelectorAll(SEL)].filter(vis);
    const boxes = els.map(e => ({ e, r: e.getBoundingClientRect() }));
    const bad = [];
    for (const a of boxes) {
      if (a.r.width >= 24 && a.r.height >= 24) continue;
      const cx = (a.r.left + a.r.right) / 2, cy = (a.r.top + a.r.bottom) / 2;
      for (const o of boxes) {
        if (o === a || o.e.contains(a.e) || a.e.contains(o.e)) continue;
        const small = o.r.width < 24 || o.r.height < 24;
        const ocx = (o.r.left + o.r.right) / 2, ocy = (o.r.top + o.r.bottom) / 2;
        const hit = small ? Math.hypot(cx - ocx, cy - ocy) < 24 : circleHitsRect(cx, cy, 12, o.r);
        if (hit) { bad.push(`${a.e.tagName.toLowerCase()}:${(a.e.getAttribute('aria-label') || a.e.textContent.trim()).slice(0, 22)} ${Math.round(a.r.width)}x${Math.round(a.r.height)} near ${(o.e.getAttribute('aria-label') || o.e.textContent.trim()).slice(0, 18)}`); break; }
      }
    }
    out[l] = { targets: els.length, violations: bad.length, sample: bad.slice(0, 5) };
  }
  return { vw: innerWidth, out };
}
