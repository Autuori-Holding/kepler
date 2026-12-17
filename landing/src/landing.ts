import { mount } from "ascii.rest";
import { banner } from "ascii.rest/banner";
import * as solarSystem from "ascii.rest/pieces/solar-system";
import * as threeBody from "ascii.rest/pieces/three-body";
import * as galaxy from "ascii.rest/pieces/galaxy";

// Each animation runs only while it is on screen, and the library itself honours "reduce motion".
function live(id: string, piece: Parameters<typeof mount>[1]) {
  const el = document.getElementById(id);
  if (!el) return;
  let stop: (() => void) | null = null;
  new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (e.isIntersecting && !stop) stop = mount(el, piece);
      else if (!e.isIntersecting && stop) { stop(); stop = null; }
    }
  }).observe(el);
}

live("title", banner("KEPLER", { font: "block", shadow: "none", fill: "█", effect: "glint" }));
live("orbit", solarSystem);
live("three", threeBody);
live("galaxy", galaxy);

// Old bookmarks such as https://kepler.studiocentos.com/#/projects keep working: the app now lives under /app/.
if (location.hash.startsWith("#/")) location.replace("/app/" + location.hash);
