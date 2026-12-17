import { mount } from "ascii.rest";
import { banner } from "ascii.rest/banner";
import * as solarSystem from "ascii.rest/pieces/solar-system";
import * as threeBody from "ascii.rest/pieces/three-body";
import * as galaxy from "ascii.rest/pieces/galaxy";

// The library starts an animation only while it is on screen and shows a still frame when the reader asks for reduced motion.
function live(id: string, piece: Parameters<typeof mount>[1]) {
  const el = document.getElementById(id);
  if (el) mount(el, piece);
}

live("title", banner("KEPLER", { font: "block", shadow: "none", fill: "█", effect: "glint" }));
live("orbit", solarSystem);
live("three", threeBody);
live("galaxy", galaxy);

// Old bookmarks such as https://kepler.studiocentos.com/#/projects keep working: the app now lives under /app/.
if (location.hash.startsWith("#/")) location.replace("/app/" + location.hash);
