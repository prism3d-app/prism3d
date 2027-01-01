import { hardwareCatalog } from "@prism3d/shared/hardware-catalog";
import { html, type SVGTemplateResult, svg } from "lit";
import type { Drawing, PrinterModel } from "./printers";

/** The printer models whose colours and tools the hardware catalog states, by its ids. */
const catalogIds: Record<string, string> = {
  "snapmaker-u1": "snapmaker-u1",
  "prusa-core-one": "prusa-core-one-plus-gen2",
  "prusa-core-one-l": "prusa-core-one-l-plus",
  "prusa-mk4s": "prusa-mk4s",
  "prusa-mini-plus": "prusa-mini-plus",
  "prusa-xl": "prusa-xl-plus",
  "bambu-x1c": "bambu-x1-carbon",
  "bambu-x1e": "bambu-x1e",
  "bambu-p1s": "bambu-p1s",
  "bambu-p2s": "bambu-p2s",
  "bambu-a1": "bambu-a1",
  "bambu-a1-mini": "bambu-a1-mini",
  "bambu-h2d": "bambu-h2d",
  "bambu-h2d-pro": "bambu-h2d-pro",
  "bambu-h2s": "bambu-h2s",
  "bambu-h2c": "bambu-h2c",
  "bambu-h3c": "bambu-h3c",
};

type Colors = { body: string; accent: string };

/** For a printer whose colours the catalog doesn't state. */
const enclosedColors: Colors = { body: "#36312E", accent: "#BE8058" };
const openColors: Colors = { body: "#9E4524", accent: "#9E4524" };

const EDGE = "var(--muted)";

function luminance(hex: string) {
  const [red = 0, green = 0, blue = 0] = [1, 3, 5].map((at) => {
    const channel = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

/** An accent too close to the body to be seen on it gives way to a grey that can be. */
function legible({ body, accent }: Colors): Colors {
  const [darker = 0, lighter = 0] = [luminance(body), luminance(accent)].sort((a, b) => a - b);
  if ((lighter + 0.05) / (darker + 0.05) >= 2) return { body, accent };
  return { body, accent: luminance(body) < 0.18 ? "#8A8D91" : "#2C2E31" };
}

function block(x: number, y: number, width: number, height: number, fill: string, radius = 0) {
  return svg`<rect x=${x} y=${y} width=${width} height=${height} rx=${radius} fill=${fill} />`;
}

function line(d: string, color: string, width: number) {
  return svg`<path d=${d} stroke=${color} stroke-width=${width} stroke-linecap="round" stroke-linejoin="round" />`;
}

function enclosure({ body, accent }: Colors) {
  return svg`<rect x="17.875" y="5.5" width="52.25" height="55" rx="4.125" fill=${body} stroke=${EDGE} stroke-width="1.5" />
    <rect x="22.55" y="11" width="42.9" height="44.55" rx="1.1" stroke=${accent} stroke-width="1.5" />
    ${line("M28.3 46.75H59.7", accent, 1.8)}`;
}

/** A rack of `places` between `from` and `to`. The first is empty: its head is in use. */
function rack(accent: string, places: number, from: number, to: number, y: number, height: number) {
  const width = Math.min(6, (to - from) / (places * 1.5));
  const gap = places > 1 ? (to - from - places * width) / (places - 1) : 0;
  return Array.from({ length: places }, (_, place) => {
    const x = Number((from + place * (width + gap)).toFixed(2));
    return place === 0
      ? svg`<rect class="rack-place" x=${x + 0.5} y=${y + 0.5} width=${width - 1} height=${height - 1} stroke=${accent} />`
      : svg`<rect class="rack-place" x=${x} y=${y} width=${Number(width.toFixed(2))} height=${height} rx="0.6" fill=${accent} />`;
  });
}

const twoNozzles = (colors: Colors) => svg`${enclosure(colors)}
  ${block(35.5, 16.5, 6, 6, colors.accent, 1)}${block(46.5, 16.5, 6, 6, colors.accent, 1)}`;

type Art = (colors: Colors, places: number) => SVGTemplateResult;

const drawings = {
  enclosed: (colors) => svg`${enclosure(colors)}
    ${line("M27.5 19.25H60.5", colors.accent, 1.6)}${block(40, 16, 8, 8, colors.accent, 1.5)}`,
  single: ({ body, accent }) => svg`
    <rect x="12.75" y="9.75" width="62.5" height="46.5" rx="5.25" fill="#E8E2D8" stroke=${body} stroke-width="1.5" />
    ${block(39, 18, 10, 10, accent, 2)}${block(26, 44, 36, 2, accent, 1)}`,
  "open-frame": ({ body, accent }) => svg`
    ${line("M26 56V8H62V56M26 22H62", EDGE, 5.5)}${line("M14 58H74", EDGE, 5)}
    ${line("M26 56V8H62V56M26 22H62", body, 3.5)}${line("M14 58H74", body, 3)}
    ${block(38, 18, 12, 11, accent, 2)}${block(18, 49, 52, 5, accent, 2.5)}`,
  /** An enclosed toolhead changer: the rack inside, along the top. */
  toolchanger: (colors, places) => svg`${enclosure(colors)}
    ${rack(colors.accent, places, 25.5, 62.5, 14, 5)}
    ${line("M25 22H63", colors.accent, 1.4)}${block(40, 24, 8, 8, colors.accent, 1)}`,
  /** An open toolhead changer: a solid back, and no line over the rack. */
  "open-toolchanger": ({ body, accent }, places) => svg`
    <path d="M11.25 7V54a5.5 5.5 0 0 0 5.5 5.5H71.25a5.5 5.5 0 0 0 5.5-5.5V7" fill=${body} stroke=${EDGE} stroke-width="1.5" />
    ${line("M14 17H74", accent, 1.6)}${rack(accent, places, 18, 70, 9, 6)}
    ${block(39, 19, 10, 10, accent, 1.5)}${block(20, 46, 48, 4, accent, 2)}`,
  "dual-nozzle": twoNozzles,
  /** Two nozzles, and two small squares at the right for the nozzle rack. */
  "nozzle-changer": (colors) => svg`${twoNozzles(colors)}
    ${block(57, 23, 4.5, 4.5, colors.accent, 0.6)}${block(57, 30, 4.5, 4.5, colors.accent, 0.6)}`,
} satisfies Record<Drawing | "dual-nozzle" | "nozzle-changer", Art>;

type Facts = (typeof hardwareCatalog.models)[number];

function facts(id: string): Facts | undefined {
  const catalogId = catalogIds[id];
  return hardwareCatalog.models.find((model) => model.id === catalogId);
}

function variant(drawing: Drawing, known: Facts | undefined): keyof typeof drawings {
  if (known?.toolChanger === "nozzle") return "nozzle-changer";
  if (known?.toolChanger === "toolhead") return drawing === "open-toolchanger" ? drawing : "toolchanger";
  return known?.toolPositions === 2 ? "dual-nozzle" : drawing;
}

function colors(drawing: Drawing, known: Facts | undefined) {
  if (known?.colorway) return legible(known.colorway);
  return drawing === "enclosed" || drawing === "toolchanger" ? enclosedColors : openColors;
}

/**
 * The workshop's own machine illustrations carry no maker's mark. A rack has `reported` places
 * when the printer reports several tools or nozzles, and otherwise as many as its model holds.
 */
export function machine(
  { id, drawing }: Pick<PrinterModel, "id" | "drawing">,
  size = 88,
  cssClass = "machine",
  reported = 0,
) {
  const known = facts(id);
  const name = variant(drawing, known);
  const places = reported > 1 ? reported : (known?.toolPositions ?? 4);
  return html`<svg class=${cssClass} width=${size} height=${Math.round((size * 66) / 88)}
    viewBox="0 0 88 66" fill="none" aria-hidden="true" data-drawing=${name}>
    ${drawings[name](colors(drawing, known), places)}
  </svg>`;
}
