import { svg } from "lit";

const shapes = {
  orbit: svg`<circle cx="12" cy="12" r="7"/><ellipse cx="12" cy="12" rx="10" ry="4"/><path d="M12 3v18"/>`,
  pan: svg`<path d="M12 2v20M2 12h20m-13-7 3-3 3 3m-3 10v7m-3-3 3 3 3-3M5 9l-3 3 3 3m14-6 3 3-3 3"/>`,
  minus: svg`<path d="M5 12h14"/>`,
  plus: svg`<path d="M5 12h14m-7-7v14"/>`,
  fit: svg`<path d="M3 8V3h5m8 0h5v5m0 8v5h-5m-8 0H3v-5"/><path d="M8 8h8v8H8z"/>`,
  reset: svg`<path d="M3 4v6h6M3.5 10A8.5 8.5 0 1 1 5 18"/>`,
  help: svg`<circle cx="12" cy="12" r="9"/><path d="M9 9a3 3 0 1 1 4 3c-.7.4-1 1-1 2m0 2v1"/>`,
};

export function icon(kind: keyof typeof shapes) {
  return svg`<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" fill="none"
    stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">${shapes[kind]}</svg>`;
}
