import { svg } from "lit";

const paths = {
  select: "M5 3l14 10-7 1.5L9 21 5 3z",
  move: "M12 2v20M2 12h20M9 5l3-3 3 3M9 19l3 3 3-3M5 9l-3 3 3 3m14-6 3 3-3 3",
  rotate: "M20 11a8 8 0 1 0-2 6M20 4v7h-7",
  scale: "M20 10V4h-6m6 0-9 9M4 10h10v10H4z",
  "lay-flat": "M4 19h16M12 4v9m0 0-3.5-3.5M12 13l3.5-3.5",
  duplicate: "M8 8h12v12H8zM16 4H4v12",
  more: "M5 12h.01M12 12h.01M19 12h.01",
  measure: "M3 16 16 3l5 5L8 21zM8 11l2 2m1-5 2 2m1-5 2 2",
};

/** Keep these icons decorative: the existing tool labels supply the accessible names. */
export function placementIcon(tool: keyof typeof paths) {
  return svg`<svg class="slicer-page-tool-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"
    fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <path d=${paths[tool]}></path></svg>`;
}
